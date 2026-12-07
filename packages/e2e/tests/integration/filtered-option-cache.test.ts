import { expect, it } from 'vitest';
import type { StepExecutor } from '../../src/agent/executor.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, runExisting } from '../helpers/run-project.ts';
import { expectReplayed, onlyActStep, readEntries } from '../helpers/trace-cache.ts';

const title = 'selects a filtered owner';
const suite = `import { test, expect, unique } from 'e2e';
test('${title}', async ({ app, agent, screen }) => {
  await app.open('/filtered-owners');
  await agent.act('Choose {owner} and display {document}', {
    params: { owner: unique('Quinn'), document: unique('Runbook') },
  });
  await expect(screen.getByTestId('document')).toHaveText('Runbook');
});`;

it('replays across different catalog rows and rejects a wrong selection, missing result or open filter', async () => {
  const app = await startFixtureApp();
  const project = createProject({ 'tests/owners.e2e.ts': suite });
  let calls = 0;
  const executor: StepExecutor = {
    name: 'owner-picker',
    version: 'test',
    async runStep(context) {
      calls++;
      const observation = await context.observe();
      await context.actions.tap({ id: nodeIdFor(observation.text, /option "Quinn"/) });
      await context.observe();
      return { status: 'passed', summary: 'Owner selected' };
    },
  };
  const config = { tests: 'tests/**/*.e2e.ts', agents: { default: { executor } }, cache: 'read-write' as const };
  try {
    app.setVariant('record');
    const recorded = await runExisting(project, { appUrl: app.url, config });
    expect(recorded.exitCode).toBe(0);
    expect(calls).toBe(1);
    const [entry] = readEntries(project);
    expect(entry?.entry.payload.goneAnchors).toContainEqual({ role: 'textbox', name: 'Find owner', controlAbsent: true });
    for (const variant of ['different-catalog', 'wrong-owner', 'wrong-result', 'filter-open', 'app-alert']) {
      app.setVariant(variant);
      const replayed = await runExisting(project, { appUrl: app.url, config: { ...config, cache: 'read-only' }, runOptions: { strictCache: true } });
      const step = onlyActStep(replayed, title);
      expect(calls).toBe(1);
      if (variant === 'different-catalog') {
        expect(replayed.exitCode).toBe(0);
        expectReplayed(step, 1);
      } else {
        expect(replayed.exitCode).toBe(2);
        expect(step.cache?.reason).toBe('end-mismatch');
      }
    }
  } finally {
    project.cleanup();
    await app.close();
  }
}, 180_000);
