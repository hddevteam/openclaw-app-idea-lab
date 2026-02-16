import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_ARTIFACT_SCHEMA_VERSION,
  validateStageArtifactPayload,
  buildStageArtifactDoc,
} from '../../stage_artifacts_contract.mjs';

test('validateStageArtifactPayload: pipeline payload should pass', () => {
  const errors = validateStageArtifactPayload({
    stage: 'pipeline',
    sequence: 0,
    payload: {
      runId: 'run_1',
      outId: '2026-02-16-extra-1000',
      ideaId: 'idea_abc',
      title: 'Test title',
      executionMode: 'sequential',
      stages: ['spec', 'build', 'review'],
      params: { model: 'gpt-5.2', lang: 'zh-CN' },
      createdAt: new Date().toISOString(),
    },
  });

  assert.deepEqual(errors, []);
});

test('validateStageArtifactPayload: stage payload should fail on missing status', () => {
  const errors = validateStageArtifactPayload({
    stage: 'build',
    sequence: 2,
    payload: {
      runId: 'run_2',
      outId: '2026-02-16-extra-1001',
      title: 'Another title',
      stage: 'build',
      sequence: 2,
      mode: 'sequential',
    },
  });

  assert.ok(errors.includes('stage payload.status must be a non-empty string'));
});

test('buildStageArtifactDoc: should attach schemaVersion and artifactType', () => {
  const doc = buildStageArtifactDoc({
    stage: 'review',
    sequence: 3,
    payload: {
      runId: 'run_3',
      outId: '2026-02-16-extra-1002',
      ideaId: null,
      title: 'Review title',
      stage: 'review',
      sequence: 3,
      mode: 'sequential',
      status: 'success',
      params: { lang: 'zh-CN' },
    },
  });

  assert.equal(doc.schemaVersion, STAGE_ARTIFACT_SCHEMA_VERSION);
  assert.equal(doc.artifactType, 'review');
  assert.equal(doc.status, 'success');
});

test('buildStageArtifactDoc: should throw on invalid payload', () => {
  assert.throws(() => {
    buildStageArtifactDoc({
      stage: 'pipeline',
      sequence: 0,
      payload: {
        runId: 'run_4',
        outId: '2026-02-16-extra-1003',
        title: 'Broken pipeline',
        executionMode: 'parallel',
        stages: [],
        params: {},
        createdAt: new Date().toISOString(),
      },
    });
  }, /Invalid stage artifact/);
});

test('validateStageArtifactPayload: visual-review payload requires sequence', () => {
  const errors = validateStageArtifactPayload({
    stage: 'visual-review',
    sequence: 4,
    payload: {
      runId: 'run_5',
      outId: '2026-02-16-extra-1004',
      ideaId: 'idea_visual',
      title: 'Visual review test',
      stage: 'visual-review',
      mode: 'sequential',
      status: 'success',
      params: { enabled: true, port: 4173 },
    },
  });

  assert.ok(errors.includes('stage payload.sequence must be a non-negative integer'));
});

test('buildStageArtifactDoc: visual-review payload with sequence should pass', () => {
  const doc = buildStageArtifactDoc({
    stage: 'visual-review',
    sequence: 4,
    payload: {
      runId: 'run_6',
      outId: '2026-02-16-extra-1005',
      ideaId: 'idea_visual_ok',
      title: 'Visual review pass',
      stage: 'visual-review',
      sequence: 4,
      mode: 'sequential',
      status: 'success',
      params: { enabled: true, port: 4173 },
      endedAt: new Date().toISOString(),
    },
  });

  assert.equal(doc.artifactType, 'visual-review');
  assert.equal(doc.sequence, 4);
});
