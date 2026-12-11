import axios, {AxiosRequestConfig} from 'axios';
import {MablApiClient} from './mablApiClient.js';
import {
  Deployment,
  DeploymentProperties,
  PullRequest,
} from './entities/Deployment.js';
import {Application} from './entities/Application.js';
import {Execution, ExecutionResult} from './entities/ExecutionResult.js';
import {prettyFormatExecution} from './table.js';
import * as core from '@actions/core';
import * as github from '@actions/github';
import {Option, AxiosError} from './interfaces.js';
import {Environment} from './entities/Environment.js';
import {ActionInputs, ActionOutputs, USER_AGENT} from './constants.js';

const DEFAULT_MABL_APP_URL = 'https://app.mabl.com';
const EXECUTION_POLL_INTERVAL_MILLIS = 10_000;
const EXECUTION_COMPLETED_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'completed',
  'terminated',
];
const GITHUB_BASE_URL = 'https://api.github.com';

export function optionalArrayInput(name: string): string[] {
  // Note: GitHub Action inputs default to '' for undefined inputs, remove these
  return core
    .getInput(name, {
      required: false,
    })
    .split(/[,\n]/)
    .filter((item) => item.length)
    .map((item) => item.trim());
}

export function optionalInput(name: string): string | undefined {
  const rawValue = core.getInput(name, {
    required: false,
  });

  if (rawValue.length > 0) {
    return rawValue;
  }
  return;
}

export function booleanInput(name: string, defaultValue = false): boolean {
  const raw = core.getInput(name, {required: false});
  if (raw.length === 0) {
    return defaultValue;
  }
  return raw.toLowerCase() === 'true';
}

export async function run(enableFailureExitCodes = true): Promise<void> {
  const wrappedFailed = (message: string): void => {
    // Allow disabling, otherwise units will always fail in workflow builds w/ process exit code 1
    if (enableFailureExitCodes) {
      core.setFailed(message);
    }
  };

  try {
    core.startGroup('Gathering inputs');
    const applicationId = optionalInput(ActionInputs.ApplicationId);
    const environmentId = optionalInput(ActionInputs.EnvironmentId);

    const apiKey = process.env.MABL_API_KEY;
    if (!apiKey) {
      wrappedFailed('env var MABL_API_KEY required');
      return;
    }

    const planLabels = optionalArrayInput(ActionInputs.PlanLabels);

    // plan override options
    const browserTypes = optionalArrayInput(ActionInputs.BrowserTypes);
    const httpHeaders = optionalArrayInput(ActionInputs.HttpHeaders);
    const uri = optionalInput(ActionInputs.Uri);
    const apiUrl = optionalInput(ActionInputs.UrlApi);
    const appUrl = optionalInput(ActionInputs.UrlApp);
    const mablBranch = optionalInput(ActionInputs.MablBranch);

    // deployment action options
    const rebaselineImages = booleanInput(ActionInputs.RebaselineImages);
    const setStaticBaseline = booleanInput(ActionInputs.SetStaticBaseline);
    const continueOnPlanFailure = booleanInput(ActionInputs.ContinueOnFailure);
    const awaitCompletion = booleanInput(ActionInputs.AwaitCompletion, true);

    const pullRequest = await getRelatedPullRequest();
    const eventTimeString = optionalInput(ActionInputs.EventTime);
    const eventTime = eventTimeString ? parseInt(eventTimeString) : Date.now();

    // Helpful warning notices
    if (uri) {
      core.warning(
        `[${ActionInputs.Uri}] has been deprecated. Please use [${ActionInputs.UrlApp}] instead.`,
      );
    }

    if (uri && appUrl) {
      core.warning(
        `Both [${ActionInputs.Uri}] and [${ActionInputs.UrlApp}] were set. The value for [${ActionInputs.UrlApp}] will be used`,
      );
    }

    const effectiveAppUrl = appUrl ?? uri;

    let properties: DeploymentProperties = {
      triggering_event_name: process.env.GITHUB_EVENT_NAME,
      repository_commit_username: process.env.GITHUB_ACTOR,
      repository_action: process.env.GITHUB_ACTION,
      repository_branch_name: process.env.GITHUB_REF,
      repository_name: process.env.GITHUB_REPOSITORY,
      repository_url: `git@github.com:${process.env.GITHUB_REPOSITORY}.git`,
    };

    if (pullRequest) {
      properties = Object.assign(properties, {
        repository_pull_request_url: pullRequest.url,
        repository_pull_request_number: pullRequest.number,
        repository_pull_request_title: pullRequest.title,
        repository_pull_request_created_at: pullRequest.created_at,
      });

      if (pullRequest.merged_at) {
        properties.repository_pull_request_merged_at = pullRequest.merged_at;
      }
    }

    const baseAppUrl = process.env.MABL_APP_URL ?? DEFAULT_MABL_APP_URL;
    const revision =
      process.env.GITHUB_EVENT_NAME === 'pull_request'
        ? github.context.payload.pull_request?.head?.sha
        : process.env.GITHUB_SHA;

    if (mablBranch) {
      core.info(`Using mabl branch [${mablBranch}]`);
    }

    core.info(`Using git revision [${revision}]`);
    core.endGroup();

    core.startGroup('Creating deployment event');
    // set up http client
    const apiClient: MablApiClient = new MablApiClient(apiKey);

    // send the deployment
    const deployment: Deployment = await apiClient.postDeploymentEvent(
      browserTypes,
      planLabels,
      httpHeaders,
      rebaselineImages,
      setStaticBaseline,
      eventTime,
      properties,
      applicationId,
      environmentId,
      effectiveAppUrl,
      apiUrl,
      revision,
      mablBranch,
    );

    core.setOutput(ActionOutputs.DeploymentId, deployment.id);

    let appOrEnv: Application | Environment | undefined;
    if (applicationId) {
      appOrEnv = await apiClient.getApplication(applicationId);
    } else if (environmentId) {
      appOrEnv = await apiClient.getEnvironment(environmentId);
    }

    // Check we have minimum viable config
    if (!appOrEnv) {
      wrappedFailed(
        'Invalid configuration. Valid "application-id" or "environment-id" must be set. No tests started.',
      );
      return; // exit
    }

    const effectiveWorkspaceId =
      appOrEnv.workspace_id ?? appOrEnv.organization_id;

    const outputLink = `${baseAppUrl}/workspaces/${effectiveWorkspaceId}/events/${deployment.id}`;
    core.info(`Deployment triggered. View output at: ${outputLink}`);

    if (!awaitCompletion) {
      core.info(
        'Test plan(s) triggered. Not awaiting completion because await-completion=false. See mabl app or APIs for final results.',
      );
      core.endGroup();
      return;
    }

    core.startGroup('Await completion of tests');

    // poll Execution result until complete
    let executionComplete = false;
    while (!executionComplete) {
      await sleep(EXECUTION_POLL_INTERVAL_MILLIS);

      const executionResult = await apiClient.getExecutionResults(
        deployment.id,
      );
      if (executionResult?.executions) {
        const pendingExecutions = getExecutionsStillPending(executionResult);

        if (pendingExecutions.length === 0) {
          executionComplete = true;
        } else {
          core.info(
            `${pendingExecutions.length} mabl plan(s) are still running`,
          );
        }
      }
    }
    core.info('mabl deployment runs have completed');
    core.endGroup();

    core.startGroup('Fetch execution results');
    const finalExecutionResult = await apiClient.getExecutionResults(
      deployment.id,
    );

    finalExecutionResult.executions.forEach((execution) => {
      core.info(prettyFormatExecution(execution));
    });

    core.setOutput(
      ActionOutputs.PlansRun,
      '' + finalExecutionResult.plan_execution_metrics.total,
    );
    core.setOutput(
      ActionOutputs.PlansPassed,
      '' + finalExecutionResult.plan_execution_metrics.passed,
    );
    core.setOutput(
      ActionOutputs.PlansFailed,
      '' + finalExecutionResult.plan_execution_metrics.failed,
    );
    core.setOutput(
      ActionOutputs.TestsRun,
      '' + finalExecutionResult.journey_execution_metrics.total,
    );
    core.setOutput(
      ActionOutputs.TestsPassed,
      '' + finalExecutionResult.journey_execution_metrics.passed,
    );
    core.setOutput(
      ActionOutputs.TestsFailed,
      '' + finalExecutionResult.journey_execution_metrics.failed,
    );

    if (deploymentSucceeded(finalExecutionResult)) {
      core.debug('Deployment plans passed');
      if (finalExecutionResult.journey_execution_metrics.failed > 0) {
        core.info(
          `${finalExecutionResult.journey_execution_metrics.failed} failed mabl test run(s) passed on retry`,
        );
      }
    } else if (continueOnPlanFailure) {
      core.warning(
        `There were ${finalExecutionResult.journey_execution_metrics.failed} test failures but the continueOnPlanFailure flag is set so the task has been marked as passing`,
      );
    } else {
      wrappedFailed(
        `${finalExecutionResult.journey_execution_metrics.failed} mabl test(s) failed`,
      );
    }
    core.endGroup();
  } catch (err) {
    wrappedFailed(
      `mabl deployment task failed for the following reason: ${err}`,
    );
  }
}

/**
 * Prefer the API's verdict, which counts a plan as passed when its automatic
 * retry passes. The failed-test count includes failed attempts that were
 * later retried, so it is only a fallback for responses without a verdict.
 */
export function deploymentSucceeded(executionResult: ExecutionResult): boolean {
  return (
    executionResult.event_status?.succeeded ??
    executionResult.journey_execution_metrics.failed === 0
  );
}

function sleep(milliseconds: number): Promise<number> {
  // eslint-disable-next-line no-restricted-globals
  return new Promise((resolve, reject): void => {
    try {
      // eslint-disable-next-line no-restricted-globals
      setTimeout(resolve, milliseconds);
    } catch (error) {
      reject(error);
    }
  });
}

function getExecutionsStillPending(
  executionResult: ExecutionResult,
): Execution[] {
  return executionResult.executions.filter((execution: Execution) => {
    return !(
      EXECUTION_COMPLETED_STATUSES.includes(execution.status) &&
      execution.stop_time
    );
  });
}

async function getRelatedPullRequest(): Promise<Option<PullRequest>> {
  const targetUrl = `${GITHUB_BASE_URL}/repos/${process.env.GITHUB_REPOSITORY}/commits/${process.env.GITHUB_SHA}/pulls`;

  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    return;
  }

  const config: AxiosRequestConfig = {
    headers: {
      Authorization: `token ${githubToken}`,
      Accept: 'application/vnd.github.groot-preview+json',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
  };
  const client = axios.create(config);

  try {
    const response = await client.get<PullRequest[]>(targetUrl, config);
    return response?.data?.[0];
  } catch (error: unknown) {
    const maybeAxiosError = error as AxiosError;
    if (maybeAxiosError.status !== 404) {
      core.warning(maybeAxiosError.message);
    }
  }

  return;
}
