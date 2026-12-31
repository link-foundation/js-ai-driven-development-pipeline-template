#!/usr/bin/env bun

/**
 * Publish to npm using OIDC trusted publishing
 * Usage: node scripts/publish-to-npm.mjs [--should-pull] [--js-root <path>]
 *   should_pull: Verify the validated release commit landed on main before publishing
 *
 * Configuration:
 * - CLI: --js-root <path> to explicitly set JavaScript root
 * - Environment: JS_ROOT=<path>
 *
 * Uses link-foundation libraries:
 * - Lockfile-installed command-stream and lino-arguments helpers
 * - command-stream: Modern shell command execution with streaming support
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 *
 * Supports both single and multi-language repository structures via a
 * configurable package root.
 */

import { execFileSync } from 'node:child_process';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { appendFileSync, mkdtempSync, rmSync } from 'fs';
import {
  checkNpmTarballSize,
  reportNpmTarballSizeError,
} from './check-npm-tarball-size.mjs';

import { getJsRoot, needsCd, parseJsRootConfig } from './js-paths.mjs';
import { isPackageVersionPublished } from './npm-registry.mjs';
import { readPackageInfo } from './package-info.mjs';
import { prepareReleasePublication } from './release-publication.mjs';
import {
  buildPublishFailureGuidance,
  isPayloadTooLargeFailure,
  isNonRetryableFailure,
} from './publish-failure-classifier.mjs';
import {
  isAlreadyPublishedError,
  publishWithRetry,
  sleep,
} from './publish-retry.mjs';
import { bootstrapDependencies } from './bootstrap-dependencies.mjs';
import { loadCommandStream, loadLinoArguments } from './use-module.mjs';

// Import link-foundation libraries
// Loaded through bootstrapDependencies: when installed helpers are unavailable,
// this script reports the failure and writes its outputs, and the process
// does not die inside module initialisation.
const [{ $ }, { makeConfig }] = await bootstrapDependencies(
  [loadCommandStream, loadLinoArguments],
  { outputs: { published: 'false' } }
);

// Parse CLI arguments using lino-arguments
const config = makeConfig({
  yargs: ({ yargs, getenv }) =>
    yargs
      .option('should-pull', {
        type: 'boolean',
        default: getenv('SHOULD_PULL', false),
        describe: 'Verify the validated release commit landed on main',
      })
      .option('js-root', {
        type: 'string',
        default: getenv('JS_ROOT', ''),
        describe:
          'JavaScript package root directory (auto-detected if not specified)',
      }),
});

const { shouldPull, jsRoot: jsRootArg } = config;

// Get JavaScript package root (auto-detect or use explicit config)
const jsRootConfig = jsRootArg || parseJsRootConfig();
const jsRoot = getJsRoot({ jsRoot: jsRootConfig, verbose: true });

const MAX_RETRIES = 3;
const RETRY_DELAY = 10000; // 10 seconds

// Store the original working directory to restore after cd commands
// IMPORTANT: command-stream's cd is a virtual command that calls process.chdir()
const originalCwd = process.cwd();

// Patterns that indicate publish failure in npm output
// Guards against false positives in CI/CD output parsing.
const FAILURE_PATTERNS = [
  'e413',
  'npm error 413',
  'payload too large',
  'packages failed to publish',
  'error occurred while publishing',
  'npm error code E',
  'npm error 404',
  'npm error 401',
  'npm error 403',
  'Access token expired',
  'ENEEDAUTH',
];

/**
 * Check if the output contains any failure patterns
 * @param {string} output - Combined stdout and stderr
 * @returns {string|null} - The matched failure pattern or null if no failure detected
 */
function detectPublishFailure(output) {
  const lowerOutput = output.toLowerCase();
  for (const pattern of FAILURE_PATTERNS) {
    if (lowerOutput.includes(pattern.toLowerCase())) {
      return pattern;
    }
  }
  return null;
}

function setOutput(key, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${key}=${value}\n`);
  }
}

/**
 * Publish the prepared tarball with output capture
 * @param {Function} shell
 * @param {string} jsRoot
 * @param {string} originalCwd
 * @returns {Promise<{result: object|null, error: Error|null}>}
 */
async function runTarballPublish(shell, jsRoot, originalCwd, archive) {
  try {
    // Use the package directory for npm configuration
    // IMPORTANT: Use .run({ capture: true }) to capture output for failure detection
    // IMPORTANT: cd is a virtual command that calls process.chdir(), so we restore after
    if (needsCd({ jsRoot })) {
      const result =
        await shell`cd ${jsRoot} && npm publish ${archive} --access public --provenance --fetch-retries=0`.run(
          {
            capture: true,
          }
        );
      process.chdir(originalCwd);
      return { result, error: null };
    }
    const result =
      await shell`npm publish ${archive} --access public --provenance --fetch-retries=0`.run(
        {
          capture: true,
        }
      );
    return { result, error: null };
  } catch (error) {
    // Restore cwd on error before retry
    if (needsCd({ jsRoot })) {
      process.chdir(originalCwd);
    }
    return { result: null, error };
  }
}

/**
 * Analyze publish result for failures using multi-layer detection
 * @param {object|null} publishResult - The result from runChangesetPublish
 * @param {Error|null} commandError - Error thrown by the command
 * @returns {Error|null} - Error if failure detected, null otherwise
 */
function analyzePublishResult(publishResult, commandError) {
  if (commandError) {
    return commandError;
  }

  const combinedOutput = publishResult
    ? `${publishResult.stdout || ''}\n${publishResult.stderr || ''}`
    : '';

  // command-stream mirrors captured output live; retain it for failure analysis.
  // Check for failure patterns in output
  const failurePattern = detectPublishFailure(combinedOutput);
  if (failurePattern) {
    console.error(`Detected publish failure: "${failurePattern}"`);
    return new Error(`Publish failed: detected "${failurePattern}" in output`);
  }

  // Check exit code (if available and non-zero)
  if (publishResult && publishResult.code !== 0) {
    console.error(`npm publish exited with code ${publishResult.code}`);
    return new Error(`Publish failed with exit code ${publishResult.code}`);
  }

  return null;
}

/**
 * Run a single publish command invocation (no verification).
 * Verification is a separate failure domain handled by publishWithRetry.
 * @param {Function} shell
 * @param {string} jsRoot
 * @param {string} originalCwd
 * @returns {Promise<{success: boolean, error: Error|null, output: string}>}
 */
async function runPublishCommand(shell, jsRoot, originalCwd, archive) {
  const { result, error } = await runTarballPublish(
    shell,
    jsRoot,
    originalCwd,
    archive
  );
  const analysisError = analyzePublishResult(result, error);
  const output = [
    analysisError?.message || '',
    result?.stdout || '',
    result?.stderr || '',
    error?.stdout || '',
    error?.stderr || '',
  ].join('\n');

  if (analysisError) {
    // Mark permanent payload, authentication and registry failures so
    // the retry loop can fail fast with actionable guidance without burning
    // through MAX_RETRIES.
    if (
      isPayloadTooLargeFailure(output) ||
      (!isAlreadyPublishedError(output) && isNonRetryableFailure(output))
    ) {
      analysisError.nonRetryable = true;
      analysisError.publishOutput = output;
    }
    return { success: false, error: analysisError, output };
  }

  return { success: true, error: null, output };
}

async function main() {
  const destination = mkdtempSync(join(tmpdir(), 'npm-release-'));
  try {
    if (process.env.GITHUB_SHA || shouldPull) {
      await prepareReleasePublication({ verifyRemote: shouldPull, jsRoot });
    }

    // Get current version
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    setOutput('packaged_commit', commit);
    const { name: packageName, version: currentVersion } = readPackageInfo({
      jsRoot,
    });
    console.log(`Package to publish: ${packageName}`);
    console.log(`Current version to publish: ${currentVersion}`);

    // Check if this version is already published on npm
    console.log(
      `Checking if version ${currentVersion} is already published...`
    );
    const pack = prepareTarball(packageName, currentVersion, destination);
    const archive = join(destination, pack.filename);
    const verify = () =>
      isPackageVersionPublished(packageName, currentVersion, {
        integrity: pack.integrity,
      });
    const isAlreadyPublished = await verify();

    if (isAlreadyPublished) {
      console.log(`Version ${currentVersion} is already published to npm`);
      setOutput('published', 'true');
      setOutput('published_version', currentVersion);
      setOutput('already_published', 'true');
      return;
    }

    // Version not found on npm (E404), proceed with publish
    console.log(
      `Version ${currentVersion} not found on npm, proceeding with publish...`
    );

    const { success, error } = await publishWithRetry({
      publish: () => runPublishCommand($, jsRoot, originalCwd, archive),
      verify,
      maxRetries: MAX_RETRIES,
      retryDelay: RETRY_DELAY,
      sleepFn: sleep,
      log: (message) => console.log(message),
    });

    if (success) {
      setOutput('published', 'true');
      setOutput('published_version', currentVersion);
      console.log(`\u2705 Published ${packageName}@${currentVersion} to npm`);
      return;
    }

    console.error(`\u274C Publish failed: ${error.message}`);
    // Permanent refusals need guidance specific to their cause.
    if (error?.nonRetryable && !error?.verificationFailed) {
      console.error(
        buildPublishFailureGuidance(
          packageName,
          error.publishOutput || error.message
        )
      );
    }
    process.exitCode = 1;
  } catch (error) {
    // Restore cwd on error
    process.chdir(originalCwd);
    console.error('Error:', error.message);
    process.exitCode = 1;
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

main();

function prepareTarball(packageName, currentVersion, destination) {
  let reports;
  try {
    reports = checkNpmTarballSize({ cwd: jsRoot || '.', destination });
  } catch (error) {
    reportNpmTarballSizeError(error);
    throw error;
  }
  const [pack] = reports;
  if (
    reports.length !== 1 ||
    pack.name !== packageName ||
    pack.version !== currentVersion ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pack.integrity) ||
    basename(pack.filename) !== pack.filename ||
    !pack.filename.endsWith('.tgz')
  ) {
    throw new Error('Invalid release tarball identity');
  }
  return pack;
}
