#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Quote newlines and escape modern and legacy workflow command delimiters.
const quote = (value) =>
  JSON.stringify(String(value))
    .replaceAll('::', '\\u003a\\u003a')
    .replaceAll('##[', '##\\u005b');

function reportsIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    return entry.isDirectory()
      ? reportsIn(file)
      : entry.isFile() && /\.sarif(?:\.json)?$/.test(entry.name)
        ? [file]
        : [];
  });
}

function describeNotification(notification) {
  const descriptor =
    notification?.descriptor?.id ??
    notification?.associatedRule?.id ??
    'unknown diagnostic';
  const locations = Array.isArray(notification?.locations)
    ? notification.locations
        .map((location) => {
          const physical = location?.physicalLocation;
          return `${physical?.artifactLocation?.uri ?? 'unknown location'}:${physical?.region?.startLine ?? '?'}`;
        })
        .join(', ')
    : '';
  return `${descriptor} ${locations}`;
}

function validNotification(notification, message, level) {
  return (
    notification &&
    !Array.isArray(notification) &&
    typeof notification === 'object' &&
    typeof message === 'string' &&
    ['error', 'warning', 'note', 'none'].includes(level)
  );
}

function invocationDiagnostics(invocation, file, runIndex) {
  const failures = [];
  for (const key of [
    'toolExecutionNotifications',
    'toolConfigurationNotifications',
  ]) {
    const notifications = invocation[key];
    if (notifications === undefined) {
      continue;
    }
    if (!Array.isArray(notifications)) {
      failures.push(`${file} run ${runIndex}: malformed ${key}`);
      continue;
    }
    for (const notification of notifications) {
      const level = notification?.level ?? 'warning';
      const message =
        notification?.message?.text ?? notification?.message?.markdown;
      if (!validNotification(notification, message, level)) {
        failures.push(`${file} run ${runIndex}: malformed ${key} notification`);
      } else if (level === 'error' || level === 'warning') {
        failures.push(
          `${file} run ${runIndex}: ${key} ${describeNotification(notification)} [${level}] ${message}`
        );
      }
    }
  }
  return failures;
}

function findingKey(ruleId, path, hash) {
  return JSON.stringify([ruleId, path, hash]);
}

function loadAcceptedFindings(file) {
  const entries = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(entries)) {
    throw new Error('Accepted CodeQL findings must be an array');
  }
  const accepted = new Map();
  for (const entry of entries) {
    const fields = [
      'ruleId',
      'path',
      'primaryLocationLineHash',
      'alert',
      'reason',
    ];
    if (
      !fields.every(
        (field) => typeof entry?.[field] === 'string' && entry[field].trim()
      ) ||
      !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/security\/code-scanning\/[1-9]\d*$/.test(
        entry.alert
      )
    ) {
      throw new Error('Malformed accepted CodeQL finding');
    }
    const key = findingKey(
      entry.ruleId,
      entry.path,
      entry.primaryLocationLineHash
    );
    if (accepted.has(key)) {
      throw new Error('Duplicate accepted CodeQL finding');
    }
    accepted.set(key, entry);
  }
  return accepted;
}

function describeFinding({ rule, path, line, hash, level, message }) {
  return `${rule ?? 'unknown rule'} at ${path ?? 'unknown path'}:${line} (primaryLocationLineHash ${hash ?? 'missing'}) [${level ?? 'unspecified severity'}] ${message?.text ?? 'CodeQL finding'}`;
}

function checkFinding(finding, context, evidence) {
  const {
    ruleId: rule,
    locations,
    partialFingerprints,
    level,
    message,
  } = finding ?? {};
  const location = locations?.[0]?.physicalLocation;
  const path = location?.artifactLocation?.uri;
  const line = location?.region?.startLine ?? '?';
  const hash = partialFingerprints?.primaryLocationLineHash;
  if (rule) {
    evidence.rules.add(rule);
  }
  const key = findingKey(rule, path, hash);
  const entry = evidence.accepted.get(key);
  if (entry) {
    evidence.matched.add(key);
    evidence.notice(
      `::notice title=Accepted CodeQL finding::${quote(`${rule} at ${path}:${line} (${entry.alert}) ${entry.reason}`)}`
    );
    return [];
  }
  return [
    `${context}: ${describeFinding({ rule, path, line, hash, level, message })}`,
  ];
}

function validInvocations(invocations) {
  return (
    Array.isArray(invocations) &&
    invocations.every((invocation) => invocation?.executionSuccessful === true)
  );
}

function checkRun(run, index, file, evidence) {
  const { tool, results, invocations = [] } = run ?? {};
  const name = tool?.driver?.name;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    !Array.isArray(results) ||
    !validInvocations(invocations)
  ) {
    throw new Error(
      `Invalid results/tool or unsuccessful invocation in run ${index}`
    );
  }
  for (const component of [run.tool.driver, ...(run.tool.extensions ?? [])]) {
    for (const rule of component.rules ?? []) {
      if (rule?.id) {
        evidence.rules.add(rule.id);
      }
    }
  }
  return [
    ...invocations.flatMap((invocation) =>
      invocationDiagnostics(invocation, file, index)
    ),
    ...results.flatMap((finding) =>
      checkFinding(finding, `${file} run ${index}`, evidence)
    ),
  ];
}

function checkReport(file, evidence) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  if (
    report?.version !== '2.1.0' ||
    !Array.isArray(report.runs) ||
    !report.runs.length
  ) {
    throw new Error('Invalid SARIF version or missing runs');
  }
  return report.runs.flatMap((run, index) => {
    try {
      return checkRun(run, index, file, evidence);
    } catch (error) {
      return [`${file}: ${error.message}`];
    }
  });
}

function checkInterpreter(directory, failures) {
  const logs = join(directory, 'interpreter');
  try {
    const evidenceFiles = readdirSync(logs).filter((name) =>
      name.endsWith('.log')
    );
    if (!evidenceFiles.length) {
      failures.push('Missing CodeQL interpreter logs');
    }
    for (const name of evidenceFiles) {
      const content = readFileSync(join(logs, name), 'utf8');
      if (!content.trim() || /\b(?:ERROR|FATAL)\b/.test(content)) {
        failures.push(`Empty or failed CodeQL interpreter log: ${name}`);
      }
    }
  } catch (error) {
    failures.push(error.message);
  }
}

export function checkCodeqlResults(
  directory,
  log = console.error,
  { acceptedFile, notice = console.log } = {}
) {
  const evidence = {
    accepted: acceptedFile ? loadAcceptedFindings(acceptedFile) : new Map(),
    matched: new Set(),
    rules: new Set(),
    notice,
  };
  const files = reportsIn(directory);
  if (!files.length) {
    throw new Error(`Missing CodeQL SARIF reports: ${directory}`);
  }
  const failures = [];
  checkInterpreter(directory, failures);
  for (const file of files) {
    try {
      failures.push(...checkReport(file, evidence));
    } catch (error) {
      failures.push(`${file}: ${error.message}`);
    }
  }
  for (const [key, entry] of evidence.accepted) {
    if (evidence.rules.has(entry.ruleId) && !evidence.matched.has(key)) {
      failures.push(
        `Stale accepted CodeQL finding: ${entry.ruleId} at ${entry.path} (primaryLocationLineHash ${entry.primaryLocationLineHash})`
      );
    }
  }
  for (const failure of failures) {
    log(quote(failure));
  }
  if (failures.length) {
    throw new Error(
      `CodeQL result gate rejected ${failures.length} finding(s) or report error(s)`
    );
  }
  return files.length;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    console.log(
      `CodeQL result gate: ${checkCodeqlResults(
        process.argv[2] || 'codeql-results',
        console.error,
        {
          acceptedFile:
            process.argv[3] || '.github/codeql/accepted-findings.json',
        }
      )} clean report(s)`
    );
  } catch (error) {
    console.error(quote(error.message));
    process.exitCode = 1;
  }
}
