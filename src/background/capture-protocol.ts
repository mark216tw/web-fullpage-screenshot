export interface PageGeometry {
  viewportW: number;
  viewportH: number;
  clientW: number;
  clientH: number;
  pageH: number;
  pixelRatio: number;
}

export interface PageSample extends PageGeometry {
  x: number;
  y: number;
}

export interface PrepareResult extends PageGeometry {
  title: string;
  url: string;
}

export interface Progress {
  text: string;
  ratio: number;
  hint: string;
}

export interface PageCommands {
  prepare: { input: { maxHeight: number; progress: Progress }; output: PrepareResult };
  scroll: { input: { y: number; index: number; count: number }; output: PageSample };
  sample: { input: undefined; output: PageSample };
  restore: { input: Progress; output: undefined };
}

export type PageRequest = {
  [K in keyof PageCommands]: { command: K; input: PageCommands[K]['input'] };
}[keyof PageCommands];

export type PageReply =
  | { ok: true; output: PageCommands[keyof PageCommands]['output'] }
  | { ok: false };
