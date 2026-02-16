export const STAGE_ARTIFACT_SCHEMA_VERSION = '1.0.0';

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function validateStageArtifactPayload({ stage, sequence, payload }) {
  const errors = [];
  if (!Number.isInteger(sequence) || sequence < 0) {
    errors.push('sequence must be a non-negative integer');
  }
  if (!stage || typeof stage !== 'string') {
    errors.push('stage must be a non-empty string');
  }
  if (!isPlainObject(payload)) {
    errors.push('payload must be an object');
    return errors;
  }

  const mustStr = ['runId', 'outId', 'title'];
  for (const key of mustStr) {
    if (!payload[key] || typeof payload[key] !== 'string') {
      errors.push(`${key} must be a non-empty string`);
    }
  }

  if (payload.ideaId != null && typeof payload.ideaId !== 'string') {
    errors.push('ideaId must be string or null/undefined');
  }

  if (stage === 'pipeline') {
    if (payload.executionMode !== 'sequential') {
      errors.push('pipeline.executionMode must be "sequential"');
    }
    if (!Array.isArray(payload.stages) || payload.stages.length === 0) {
      errors.push('pipeline.stages must be a non-empty array');
    }
    if (!isPlainObject(payload.params)) {
      errors.push('pipeline.params must be an object');
    }
    if (!payload.createdAt || typeof payload.createdAt !== 'string') {
      errors.push('pipeline.createdAt must be a timestamp string');
    }
    return errors;
  }

  // stage/visual-review documents
  if (!payload.stage || typeof payload.stage !== 'string') {
    errors.push('stage payload.stage must be a non-empty string');
  }
  if (!Number.isInteger(payload.sequence) || payload.sequence < 0) {
    errors.push('stage payload.sequence must be a non-negative integer');
  }
  if (!payload.mode || typeof payload.mode !== 'string') {
    errors.push('stage payload.mode must be a non-empty string');
  }
  if (!payload.status || typeof payload.status !== 'string') {
    errors.push('stage payload.status must be a non-empty string');
  }

  if (payload.input != null && !isPlainObject(payload.input)) {
    errors.push('stage payload.input must be an object when present');
  }
  if (payload.params != null && !isPlainObject(payload.params)) {
    errors.push('stage payload.params must be an object when present');
  }
  if (payload.error != null && !isPlainObject(payload.error)) {
    errors.push('stage payload.error must be an object when present');
  }

  return errors;
}

export function buildStageArtifactDoc({ stage, sequence, payload }) {
  const validationErrors = validateStageArtifactPayload({ stage, sequence, payload });
  if (validationErrors.length) {
    throw new Error(`Invalid stage artifact (${stage}#${sequence}): ${validationErrors.join('; ')}`);
  }

  return {
    schemaVersion: STAGE_ARTIFACT_SCHEMA_VERSION,
    artifactType: stage,
    ...payload,
  };
}
