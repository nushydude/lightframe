export function replaceFileNameInPath(filePath: string, nextFileName: string): string {
  const lastSeparator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return lastSeparator === -1
    ? nextFileName
    : `${filePath.slice(0, lastSeparator + 1)}${nextFileName}`;
}
