import assert from 'node:assert/strict';
import test from 'node:test';
import { extractRustCommandsFromFile, inspectTsFile } from '../check-ipc-contract.mjs';

const sampleRust = `
#[tauri::command]
pub async fn open_folder_session(
    app: tauri::AppHandle,
    folder_path: Option<String>,
) -> Result<(), String> { Ok(()) }

#[tauri::command]
pub async fn close_folder_session(
    session_id: String,
    discard_only: Option<bool>,
) -> Result<(), String> { Ok(()) }

#[tauri::command]
pub fn take_startup_session(app: tauri::AppHandle) -> Result<(), String> { Ok(()) }
`;

test('check-ipc-contract verifies local invoke wrappers, unknown keys, and missing required params', () => {
  const rustCommands = extractRustCommandsFromFile(sampleRust);
  const registered = new Set(rustCommands.keys());

  const validErrors = [];
  const validCount = inspectTsFile(
    'src/services/folderSession.ts',
    `
      import { invoke } from '@tauri-apps/api/core';
      async function open(command: string, args: Record<string, unknown> = {}) {
        return invoke(command, args);
      }
      export const openFolder = (folderPath?: string) => open('open_folder_session', { folderPath });
      export const startup = () => open('take_startup_session');
      export const close = (sessionId: string, discardOnly?: boolean) =>
        invoke('close_folder_session', {
          sessionId,
          ...(discardOnly ? { discardOnly: true } : {}),
        });
      export const openExternal = () => window.open('https://example.com');
    `,
    registered,
    rustCommands,
    validErrors
  );

  assert.equal(validCount, 3);
  assert.deepEqual(validErrors, []);

  const invalidErrors = [];
  inspectTsFile(
    'src/services/broken.ts',
    `
      import { invoke } from '@tauri-apps/api/core';
      async function open(command: string, args: Record<string, unknown> = {}) {
        return invoke(command, args);
      }
      open('open_folder_session', { wrongKey: true });
      open('unregistered_command');
      invoke('close_folder_session');
      invoke('close_folder_session', { discardOnly: true });
      invoke('close_folder_session', {
        sessionId: 's1',
        ...(true ? { bogusSpreadKey: 1 } : {}),
      });
      invoke('close_folder_session', {
        sessionId: 's1',
        ...(true && { badKey: 1 }),
      });
      invoke('close_folder_session', {
        ...(true ? { discardOnly: true } : {}),
      });
    `,
    registered,
    rustCommands,
    invalidErrors
  );

  assert.equal(invalidErrors.length, 7);
  assert.match(invalidErrors[0], /passes unknown key 'wrongKey'/);
  assert.match(invalidErrors[1], /command 'unregistered_command' is not registered/);
  assert.match(invalidErrors[2], /omits required parameter\(s\): sessionId/);
  assert.match(invalidErrors[3], /missing required parameter\(s\): sessionId/);
  assert.match(invalidErrors[4], /passes unknown key 'bogusSpreadKey'/);
  assert.match(invalidErrors[5], /passes unknown key 'badKey'/);
  assert.match(invalidErrors[6], /missing required parameter\(s\): sessionId/);
});
