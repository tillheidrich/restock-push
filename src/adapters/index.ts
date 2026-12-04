import type { AdapterKind } from '../types.js';
import type { Adapter } from './common.js';
import { jsonLdAdapter } from './jsonld.js';

export const adapters: Record<AdapterKind, Adapter> = {
  jsonld: jsonLdAdapter,
};
