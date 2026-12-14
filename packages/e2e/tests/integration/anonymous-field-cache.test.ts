import { expect, it } from 'vitest';
import type { StepExecutor } from '../../src/agent/executor.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, runExisting } from '../helpers/run-project.ts';
import { expectReplayed, onlyActStep, readEntries } from '../helpers/trace-cache.ts';

const title = 'changes audio';
const suite = `import { test, expect } from 'e2e';
test('${title}', async ({ app, agent, screen }) => {
  await app.open('/settings-fields');
  await agent.act('Toggle Audio');
  await expect(screen.getByRole('status', { name: 'Result' })).toHaveText('Audio changed');
});`;

it('replays a class-only switch after the form rows trade places', async () => {
  const app = await startFixtureApp();
  const project = createProject({ 'tests/settings.e2e.ts': suite });
  let calls = 0;
  const executor: StepExecutor = {
    name: 'settings',
    version: 'test',
    async runStep(context) {
      calls++;
      const observation = await context.observe();
      const line = observation.text.split('\n').find(row => row.includes('class="toggle"'));
      await context.actions.tap({ id: nodeIdFor(line ?? observation.text, /class="toggle"/u) });
      await context.observe();
      return { status: 'passed', summary: 'Audio changed' };
    },
  };
  const config = { tests: 'tests/**/*.e2e.ts', agents: { default: { executor } }, cache: 'read-write' as const };
  try {
    app.setVariant('record');
    const recorded = await runExisting(project, { appUrl: app.url, config });
    expect(recorded.exitCode, JSON.stringify(recorded.report.run.errors)).toBe(0);
    const [entry] = readEntries(project);
    expect(entry?.entry.payload.actions[0]).toMatchObject({ target: { domClass: 'toggle', within: 'field:  Audio' } });
    expect(entry?.entry.payload.actions[0]).not.toHaveProperty('target.position');
    app.setVariant('reordered');
    const replay = await runExisting(project, { appUrl: app.url, config: { ...config, cache: 'read-only' }, runOptions: { strictCache: true } });
    expect(replay.exitCode).toBe(0);
    expectReplayed(onlyActStep(replay, title), 1);
    expect(calls).toBe(1);
  } finally {
    project.cleanup();
    await app.close();
  }
}, 90_000);
