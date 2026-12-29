// Public catalog fields only. Discovery records can also contain headers,
// settings and other private provider data, so never copy them wholesale.
import { extractOutputTokens } from './context.js';

function flag(...values) {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
    if (typeof value?.supported === 'boolean') return value.supported;
  }
}

const media = new Set(['text', 'image', 'audio', 'video', 'pdf']);

function modalitiesOf(model) {
  const modalities = {};
  for (const side of ['input', 'output']) {
    const values = model.modalities?.[side] ?? model.architecture?.[side + '_modalities'] ?? model[side + '_modalities'];
    if (!Array.isArray(values)) continue;
    const known = [...new Set(values.filter((v) => media.has(v)))];
    if (known.length) modalities[side] = known;
  }
  return modalities;
}

function pricingOf(raw) {
  if (!raw || typeof raw !== 'object') return;
  if (Array.isArray(raw)) {
    const prices = raw.filter((row) => !Array.isArray(row)).map(pricingOf).filter(Boolean);
    return prices.length ? prices : undefined;
  }
  const prices = {};
  for (const key of ['input', 'output', 'prompt', 'completion', 'cache_read', 'cache_write']) {
    const value = raw[key];
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) prices[key] = n;
  }
  if (Object.keys(prices).length) return prices;
}

// Highest priority first, field by field. Missing support is not an
// affirmative claim and is distinct from an explicit false.
export function modelCapabilities(...sources) {
  const result = {};
  const modalities = {};
  for (const model of sources) {
    if (!model) continue;
    const caps = model.capabilities;
    const modes = modalitiesOf(model);
    modalities.input ??= modes.input;
    modalities.output ??= modes.output;
    result.tools ??= flag(model.tools, model.tool_call, caps?.tools);
    result.reasoning ??= flag(model.reasoning, caps?.reasoning);
    result.vision ??= flag(model.vision, caps?.vision, caps?.input?.image, modes.input?.includes('image'));
    result.pricing ??= pricingOf(model.pricing ?? model.cost);
    result.outputTokens ??= extractOutputTokens(model);
  }
  if (modalities.input || modalities.output) {
    result.modalities = Object.fromEntries(Object.entries(modalities).filter(([, values]) => values));
  }
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value != null));
}

export function matchesModel(entry, filters) {
  if (filters.search) {
    const hay = `${entry.id} ${entry.name || ''} ${entry.provider || ''} ${entry.modelId || ''}`.toLowerCase();
    if (!hay.includes(filters.search)) return false;
  }
  if (filters.minContext && !(entry.contextTokens >= filters.minContext)) return false;
  for (const key of ['tools', 'vision', 'reasoning']) {
    if (filters[key] != null && entry[key] !== filters[key]) return false;
  }
  return true;
}
