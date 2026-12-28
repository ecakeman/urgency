import { describe, expect, it } from 'vitest';
import { CONTRACT_FORMAT_VERSION } from '@urgency/contracts';

describe('@urgency/contracts public package entry', () => {
  it('loads the built ESM export with the supported format version', () => {
    expect(CONTRACT_FORMAT_VERSION).toBe(1);
  });
});
