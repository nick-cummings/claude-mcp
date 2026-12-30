import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JobCipher } from '../src/jobs/crypto.js';
import { maintenancePolicy } from '../src/maintenance.js';

describe('encrypted relay jobs', () => {
  const ref = { owner: 'a', grant: 'one', id: randomUUID() };
  const tool = 'ask_claude';
  const keys = { current: randomBytes(32).toString('base64'), previous: randomBytes(32).toString('base64') };
  const cipher = new JobCipher({ activeKeyId: 'current', keys });
  const message = { text: 'private answer with a Unicode ✓', file: '🌐' };
  it('randomizes encryption, protects context and remains readable after rotation', () => {
    const old = new JobCipher({ activeKeyId: 'previous', keys });
    const data = old.seal(ref, tool, 'input', message);
    expect(data).not.toContain(message.text);
    expect(old.seal(ref, tool, 'input', message)).not.toBe(data);
    expect(cipher.open(ref, tool, 'input', data)).toEqual(message);
    for (const other of [{ owner: 'b' }, { grant: 'two' }, { id: randomUUID() }]) {
      expect(() => cipher.open({ ...ref, ...other }, tool, 'input', data)).toThrow();
    }
    expect(() => cipher.open(ref, tool, 'checkpoint', data)).toThrow();
    expect(() => cipher.open(ref, 'generate_cad', 'input', data)).toThrow();
    const fields = JSON.parse(data);
    fields[3] = Buffer.from('replacement').toString('base64');
    expect(() => cipher.open(ref, tool, 'input', JSON.stringify(fields))).toThrow();
  });

  it('defaults to reporting and requires an explicit positive interval to enable cleanup', () => {
    expect(maintenancePolicy({})).toEqual({ mode: 'report', days: 30 });
    for (const value of [undefined,'','-1','0','0.1',' 2','NaN','1e4']) {
      expect(() => maintenancePolicy({ RELAY_CLEANUP_MODE: 'delete', RELAY_INACTIVITY_DAYS: value })).toThrow();
    }
    expect(() => maintenancePolicy({ RELAY_CLEANUP_MODE: 'enabled' })).toThrow();
    expect(maintenancePolicy({ RELAY_CLEANUP_MODE: 'delete', RELAY_INACTIVITY_DAYS: '90' })).toEqual({ mode: 'delete', days: 90 });
  });
});
