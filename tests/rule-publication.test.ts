import { expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import { RuleService } from '../src/services/rule-service.js';

function serviceWithPointer() {
  let active: string | null = 'old';
  const updatedAt = new Date('2026-03-01T00:00:00Z');
  const read = vi.fn(async () => [{ versionId: active, updatedAt }]);
  const db = { select: () => ({ from: () => ({ where: read }) }) } as unknown as Database;
  const service = new RuleService(db);
  const load = vi.spyOn(service, 'get').mockImplementation(async (id) => ({
    id, rules: [], contentHash: 'test-hash', createdAt: updatedAt, publishedAt: updatedAt,
  }));
  return { service, read, load, setActive: (id: string | null) => { active = id; } };
}

it('checks the pointer for every capture and shares compilation by immutable version', async () => {
  const { service, read, load, setActive } = serviceWithPointer();
  const [first, second] = await Promise.all([service.capture(), service.capture()]);
  expect(first).toBe(second);
  expect(first.versionId).toBe('old');
  expect(load).toHaveBeenCalledTimes(1);
  setActive('new');
  const next = await service.capture();
  expect(next.versionId).toBe('new');
  expect(first.versionId).toBe('old');
  expect(load).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(3);
});

it('fails closed on a pointer failure or null pointer, and retries a failed cache fill', async () => {
  const { service, read, load, setActive } = serviceWithPointer();
  await service.recoverActive();
  read.mockRejectedValueOnce(new Error('database unavailable'));
  await expect(service.capture()).rejects.toThrow('database unavailable');
  setActive(null);
  await expect(service.capture()).rejects.toMatchObject({ code: 'no_active_version' });
  setActive('new');
  load.mockRejectedValueOnce(new Error('version read failed'));
  await expect(service.capture()).rejects.toThrow('version read failed');
  expect((await service.capture()).versionId).toBe('new');
  expect(load).toHaveBeenCalledTimes(3);
});
