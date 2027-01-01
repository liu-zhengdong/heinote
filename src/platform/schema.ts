export {
  CollectionHandle,
  schema,
  t,
  type FileUrl,
  type RecordPatch,
  type RichText,
} from "../../schema-dsl";

export const fonts = { load: async (_family: string) => {} };
export const routes = { listen: (listener: (route: string) => void) => {
  const onPop = () => listener(location.pathname + location.search + location.hash);
  window.addEventListener("popstate", onPop);
  return () => window.removeEventListener("popstate", onPop);
} };
export const log = { error: async (message: string, data: unknown) => { console.error(message, data); } };
export const isRetryable = (error: unknown) => error instanceof TypeError || (error as { status?: number })?.status === 503;
export type { LiveCollection } from "./live";
