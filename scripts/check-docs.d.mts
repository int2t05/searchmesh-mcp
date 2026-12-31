export function checkProcessDocPath(relPath: string): string[];
export function checkNoTestSkips(file: string, code: string): string[];
export function checkMarkdownContent(
  relPath: string,
  content: string,
  baseDir: string,
  pathExists?: (targetPath: string) => boolean,
): string[];
export function extractConfigEnvVars(source: string): Set<string>;
export function extractRegisteredTools(source: string): Set<string>;
export function extractMetaVersion(source: string): string | null;
export function extractIndexedAdrs(readmeContent: string, adrDir?: string): Set<string>;
export function checkSmokeLiveSync(
  extrasSrc: string,
  smokeLiveSrc: string,
  archContent: string,
): string[];
