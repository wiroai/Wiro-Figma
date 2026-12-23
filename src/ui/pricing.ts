import { discountOf, formatUsd, shortPricing } from './format';
import { allParameters, isFileParameter } from './models';
import type { ModelDetail, PriceRow } from './types';

// The price shown before a run, worked out from the model's price rows the way
// Wiro AI bills them. A run is billed with the first row whose values all match
// its settings. When rows count files (QUANTITY:n), it is the matching row with
// the highest count at or below the files the run sends. The row's method says
// what its price is for: the run, each output file, the pixels of the output
// image and so on. A run that matches no row is billed for the time it takes.

type Params = Readonly<Record<string, unknown>>;

const isBlank = (value: unknown) => value === undefined || value === null || value === '';

/** How many files a file input's value holds. */
function filesIn(value: unknown): number {
  if (Array.isArray(value)) return value.filter((entry) => !isBlank(entry)).length;
  return isBlank(value) ? 0 : 1;
}

/** The settings Wiro AI bills: the model's default stands in for each one left out, files aside. */
function billedParams(detail: ModelDetail, params: Params): Params {
  const billed: Record<string, unknown> = { ...params };
  for (const param of allParameters(detail)) {
    if (billed[param.id] === undefined && !isBlank(param.default) && !param.id.includes('input')) {
      billed[param.id] = param.default;
    }
  }
  return billed;
}

function quantityOf(value: unknown): number | undefined {
  const match = /^QUANTITY:(\d+)$/.exec(String(value));
  return match ? Number(match[1]) : undefined;
}

function sameValue(listed: unknown, value: unknown): boolean {
  if (isBlank(value)) return false;
  if (typeof listed === 'number') return Number(value) === listed;
  return String(value).toLowerCase() === String(listed).toLowerCase();
}

/** The row Wiro AI bills these settings with, or undefined when none applies. */
export function matchingRow(prices: readonly PriceRow[], params: Params): PriceRow | undefined {
  let best: PriceRow | undefined;
  let most = -1;
  for (const row of prices) {
    let count = 0;
    const matches = Object.entries(row.inputs).every(([id, listed]) => {
      const quantity = quantityOf(listed);
      if (quantity === undefined) return sameValue(listed, params[id]);
      count += quantity;
      return quantity <= filesIn(params[id]);
    });
    if (matches && count > most) {
      best = row;
      most = count;
    }
  }
  return best;
}

/** What one run costs: the least and the most, which differ when Wiro AI decides or measures something later. */
interface RunPrice {
  least: number;
  most: number;
  /** The part of `least` that is for the input images, on a model that charges for each. */
  images?: { count: number; amount: number };
  /** The price is close, not exact. */
  about?: boolean;
}

function positive(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** With Sequential Images off, Wan 2.7 Image makes at most this many images. */
const MOST_SEPARATE = 4;

/**
 * How many files a run makes: what its count setting asks for, else one per
 * input file on a model without a prompt, such as an upscaler, else one. With
 * maxImages or enableSequential the model decides, up to the number set.
 */
function outputFiles(detail: ModelDetail, params: Params): { least: number; most: number } {
  const items = allParameters(detail);
  const cap = Math.floor(positive(params.maxImages));
  if (cap > 0) return { least: 1, most: cap };
  let count = Math.floor(positive(params.samples) || positive(params.n));
  if (count === 0 && !items.some((item) => item.id === 'prompt')) {
    count = items.filter(isFileParameter).reduce((total, item) => total + filesIn(params[item.id]), 0);
  }
  count = Math.max(1, count);
  if (!items.some((item) => item.id === 'enableSequential')) return { least: count, most: count };
  if (String(params.enableSequential) === 'true') return { least: 1, most: count };
  return { least: Math.min(count, MOST_SEPARATE), most: Math.min(count, MOST_SEPARATE) };
}

/** The inputs whose images a price per output file can charge for. A mask or a markup is not one. */
const IMAGE_INPUTS = ['inputImage', 'inputImageUrl', 'inputImageMultiple', 'inputImageUrlMultiple'];

/** Pixels are billed in blocks of 1024 x 1024, and part of a block counts as a whole one. */
const BLOCK_PIXELS = 1024 * 1024;
/** The most blocks of an image whose size is not known yet; an input image never counts for more. */
const MOST_BLOCKS = 4;

/** The first output image's blocks, then each input image's when the row counts them. */
function pixelPrice(row: PriceRow, params: Params): RunPrice {
  const pixels = positive(params.width) * positive(params.height);
  const output = (blocks: number) => row.price + (blocks - 1) * (row.priceExtra ?? 0);
  const blocks = Math.ceil(pixels / BLOCK_PIXELS);
  const counted = Object.keys(row.inputs)
    .filter((id) => quantityOf(row.inputs[id]) !== undefined)
    .at(-1);
  const charged = counted !== undefined && quantityOf(row.inputs[counted])! > 0;
  const images = charged ? filesIn(params[counted]) * (row.priceInput ?? 0) : 0;
  return {
    least: output(blocks || 1) + images,
    most: output(blocks || MOST_BLOCKS) + images * MOST_BLOCKS,
  };
}

/** What a run billed with this row costs, or undefined when only the end of the run tells. */
function runPrice(row: PriceRow, detail: ModelDetail, params: Params): RunPrice | undefined {
  switch (row.priceMethod) {
    case 'per-run':
      return { least: row.price, most: row.price };
    case 'per-output-file': {
      const count = IMAGE_INPUTS.reduce((total, id) => total + filesIn(params[id]), 0);
      const added = count * (row.priceInput ?? 0);
      const files = outputFiles(detail, params);
      return {
        least: (row.price + added) * files.least,
        most: (row.price + added) * files.most,
        ...(added > 0 ? { images: { count, amount: added * files.least } } : {}),
      };
    }
    case 'per-output-megapixel':
      return pixelPrice(row, params);
    case 'per-input-character': {
      // Wiro AI counts a line break, a quote or an apostrophe as two characters, so the bill can be a little higher.
      const characters = typeof params.prompt === 'string' ? params.prompt.length : 0;
      const price = row.price * characters;
      return characters > 0 ? { least: price, most: price, about: true } : undefined;
    }
    default:
      return undefined;
  }
}

/** The units of the prices that a run's length sets. */
const UNITS: Readonly<Record<string, string>> = {
  'per-run-second': 'second of run time',
  'per-input-character': 'character of the prompt',
  'per-input-audio-second': 'second of input audio',
  'per-input-video-second': 'second of input video',
  'per-output-video-second': 'second of output video',
};

const BY_USAGE = new Set(['reported-price', 'per-total-token', 'per-realtime-turn']);

export interface Quote {
  /** The price of all the runs when it is known up front. */
  amount?: number;
  /** The most they can cost, when `amount` is only the least. */
  most?: number;
  /** One line for the panel. */
  line: string;
}

/** The price line for the runs about to start, after the model's discount. */
export function quote(options: {
  prices: readonly PriceRow[];
  detail: ModelDetail;
  /** The params of each run, with an entry for every file it sends. */
  runs: readonly Params[];
}): Quote {
  const { prices, detail, runs } = options;
  const discount = discountOf(detail);
  const left = 1 - discount / 100;
  const times = `${runs.length > 1 ? ` (${runs.length} runs)` : ''}${discount ? ` (${discount}% off)` : ''}`;
  if (discount === 100) return { amount: 0, line: `Free${times}` };

  const billed = runs.map((params) => billedParams(detail, params));
  const rows = billed.map((params) => matchingRow(prices, params));
  const costs = rows.map((row, index) => row && runPrice(row, detail, billed[index]!));
  const known = costs.filter((cost): cost is RunPrice => cost !== undefined);
  if (known.length > 0 && known.length === runs.length) {
    const sum = (amount: (cost: RunPrice) => number) => known.reduce((total, cost) => total + amount(cost), 0) * left;
    const amount = sum((cost) => cost.least);
    const most = sum((cost) => cost.most);
    if (most > amount) return { amount, most, line: `${formatUsd(amount)} to ${formatUsd(most)} for this run${times}` };
    const images = sum((cost) => cost.images?.amount ?? 0);
    const noun = known.every((cost) => cost.images?.count === 1) && runs.length === 1 ? 'image' : 'images';
    const added = images > 0 ? `, with ${formatUsd(images)} for the input ${noun}` : '';
    const about = known.some((cost) => cost.about) ? 'About ' : '';
    return { amount, line: `${about}${formatUsd(amount)} for this run${added}${times}` };
  }

  const row = rows.find((_, index) => costs[index] === undefined);
  if (row && UNITS[row.priceMethod]) {
    return { line: `${formatUsd(row.price * left)} per ${UNITS[row.priceMethod]}${times}` };
  }
  if (row && BY_USAGE.has(row.priceMethod)) {
    const estimate = detail.estimatedCostUsd;
    return {
      line:
        typeof estimate === 'number'
          ? `About ${formatUsd(estimate * left * Math.max(1, runs.length))}${times}, billed by usage`
          : `Billed by usage when the run ends${times}`,
    };
  }
  if (prices.length > 0) return { line: `Billed by the time the run takes${times}` };
  const short = shortPricing(detail);
  return {
    line: short ? `${short.charAt(0).toUpperCase()}${short.slice(1)}${times}` : `Price on the model page${times}`,
  };
}
