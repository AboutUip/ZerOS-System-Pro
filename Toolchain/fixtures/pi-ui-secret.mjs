import assert from 'node:assert/strict';

export const sessionKeyPrompt = 'Session key (hidden)  Ctrl+V to paste, Enter to use';
export const savedKeyPrompt = 'API key (hidden)  Ctrl+V to paste, Enter to save';

export function assertNoSecret(grid, marker) {
  assert.ok(!grid.text.includes(marker.slice(0, 8)), 'secret input appeared on the grid');
}

export function sessionKeyAccepted(grid, marker) {
  assertNoSecret(grid, marker);
  const composer = grid.lines[grid.rows - 3]?.trim();
  if (composer?.startsWith(sessionKeyPrompt)) {
    assert.ok(composer === sessionKeyPrompt, 'secret prompt displayed unexpected input');
    // Pi can paint the status and acceptance notice before replacing this row.
    return false;
  }
  return /^> +Message Pi or type \/help$/u.test(composer ?? '') && grid.text.includes('Key set for this endpoint and session');
}
