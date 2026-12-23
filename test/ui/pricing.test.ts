import { describe, expect, it } from 'vitest';
import { buildParams, initialValues } from '../../src/ui/models';
import { matchingRow, quote } from '../../src/ui/pricing';
import type { ModelDetail, ModelParameter, PriceRow } from '../../src/ui/types';
import fluxPro from '../fixtures/black-forest-labs_flux-2-pro.json';
import seedream from '../fixtures/bytedance_seedream-v4-5.json';
import gptImage2 from '../fixtures/openai_gpt-image-2.json';

// The rows are the ones get_model_schema gave on 2026-12-23, cut to what a test needs.
const row = (priceMethod: string, price: number, inputs: PriceRow['inputs'] = {}, more: Partial<PriceRow> = {}) => ({
  inputs,
  price,
  priceMethod,
  ...more,
});
const imageRow = (quality: string, ratio: string, price: number) =>
  row('per-output-file', price, { quality, resolution: '1k', ratio }, { priceInput: 0.01 });

const NANO = ['512', '1K', '2K', '4K'].map((resolution, index) =>
  row('per-output-file', [0.045, 0.067, 0.101, 0.151][index]!, { resolution }),
);
const GPT = [imageRow('low', '1:1', 0.006), imageRow('low', '16:9', 0.003), imageRow('high', '1:1', 0.211)];
const FLUX = [
  row('per-output-megapixel', 0.03, { inputImage: 'QUANTITY:0' }, { priceExtra: 0.015, priceInput: 0 }),
  row('per-output-megapixel', 0.03, { inputImage: 'QUANTITY:1' }, { priceExtra: 0.015, priceInput: 0.015 }),
];

function model(items: Array<Partial<ModelParameter> & { id: string }> = [], more: Partial<ModelDetail> = {}) {
  return {
    slug: 'a/b',
    title: 'B',
    categories: [],
    parameters: [
      {
        title: '',
        items: items.map((item) => ({
          type: 'text',
          label: item.id,
          required: false,
          options: [],
          advanced: false,
          ...item,
        })),
      },
    ],
    ...more,
  } as ModelDetail;
}
const prompt = { id: 'prompt', type: 'textarea' };
const image = { id: 'inputImage', type: 'combinefileinput' };

const line = (prices: PriceRow[], detail: ModelDetail, ...runs: Array<Record<string, unknown>>) =>
  quote({ prices, detail, runs }).line;

describe('quote', () => {
  it('prices each output file of each run', () => {
    const detail = model([prompt, { id: 'samples', type: 'number' }]);
    expect(quote({ prices: NANO, detail, runs: [{ resolution: '1K' }] })).toEqual({
      amount: 0.067,
      line: '$0.067 for this run',
    });
    const run = { resolution: '4K', samples: 2 };
    expect(line(NANO, detail, run, run, run)).toBe('$0.906 for this run (3 runs)');
  });

  it('fills in the default of a setting left out, as Wiro AI does', () => {
    const detail = model([prompt, { id: 'resolution', type: 'select', default: '2K' }]);
    expect(line(NANO, detail, {})).toBe('$0.101 for this run');
  });

  it('adds what each input image costs to every output file', () => {
    const detail = gptImage2 as ModelDetail;
    const params = (samples: number, files: Record<string, string[]> = {}) =>
      buildParams(
        detail,
        { ...initialValues(detail), quality: 'low', ratio: '1:1', samples: String(samples) },
        {
          prompt: 'p',
          files,
        },
      );
    expect(line(GPT, detail, params(2))).toBe('$0.012 for this run');
    const edit = params(2, { inputImage: ['layer'], inputImageMask: ['layer'] });
    expect(quote({ prices: GPT, detail, runs: [edit] })).toEqual({
      amount: 0.032,
      line: '$0.032 for this run, with $0.02 for the input image',
    });
    expect(line(GPT, detail, params(1, { inputImage: ['layer', 'style'] }))).toBe(
      '$0.026 for this run, with $0.02 for the input images',
    );
  });

  it('prices each run in its own shape', () => {
    const detail = gptImage2 as ModelDetail;
    const run = (width: number, height: number) =>
      buildParams(detail, { ...initialValues(detail), quality: 'low' }, { prompt: 'p', target: { width, height } });
    expect(line(GPT, detail, run(1080, 1080), run(1920, 1080))).toBe('$0.009 for this run (2 runs)');
  });

  it('counts one output for each input image of a model without a prompt', () => {
    const upscale = [row('per-output-file', 0.0504, { resolution: '2K' })];
    const run = { resolution: '2K', inputImage: ['layer', 'layer'] };
    expect(line(upscale, model([image]), run)).toBe('$0.101 for this run');
    expect(line(upscale, model([prompt, image]), run)).toBe('$0.05 for this run');
  });

  it('gives a range when the model decides how many images it makes', () => {
    const detail = seedream as ModelDetail;
    const one = [row('per-output-file', 0.04)];
    expect(quote({ prices: one, detail, runs: [{ maxImages: 4 }] })).toEqual({
      amount: 0.04,
      most: 0.16,
      line: '$0.04 to $0.16 for this run',
    });
    expect(line(one, detail, { maxImages: 1 })).toBe('$0.04 for this run');
    const wan = model([prompt, { id: 'samples', type: 'number' }, { id: 'enableSequential', default: 'false' }]);
    expect(line(one, wan, { samples: 9 })).toBe('$0.16 for this run');
    expect(line(one, wan, { samples: 9, enableSequential: true })).toBe('$0.04 to $0.36 for this run');
  });

  it('counts megapixels of the output, and of the input images when they cost too', () => {
    const detail = fluxPro as ModelDetail;
    expect(line(FLUX, detail, { width: 1024, height: 1024 })).toBe('$0.03 for this run');
    expect(line(FLUX, detail, { width: 1440, height: 1440 })).toBe('$0.045 for this run');
    expect(line(FLUX, detail, { width: 1440, height: 1440, inputImage: ['layer'] })).toBe(
      '$0.06 to $0.105 for this run',
    );
    expect(line(FLUX, model([prompt]), {})).toBe('$0.03 to $0.075 for this run');
  });

  it('uses the matching row with the highest file count at or below the files sent', () => {
    const counts = [0, 1, 3].map((n) => row('per-run', 0.02 + n / 100, { inputImage: `QUANTITY:${n}` }));
    const priceOf = (files: string[]) => matchingRow(counts, { inputImage: files })?.price;
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c', 'd']].map(priceOf)).toEqual([0.02, 0.03, 0.03, 0.05]);
    expect(matchingRow(GPT, { quality: 'LOW', resolution: '1k', ratio: '1:1' })?.price).toBe(0.006);
    expect(matchingRow([row('per-run', 1, { duration: 5 })], { duration: '5' })?.price).toBe(1);
  });

  it('gives the rate when the length sets the price', () => {
    const video = [row('per-input-video-second', 0.024, { resolution: '2160p' })];
    expect(line(video, model(), { resolution: '2160p', inputVideo: 'https://a.b/c.mp4' })).toBe(
      '$0.024 per second of input video',
    );
  });

  it('says about for a price per character, since some count as two', () => {
    const text = [row('per-input-character', 0.0001)];
    expect(line(text, model([prompt]), { prompt: 'Good morning' })).toBe('About $0.0012 for this run');
    const offer = model([prompt], { discountPercent: 50 });
    expect(line(text, offer, { prompt: 'Good morning' })).toBe('About $0.0006 for this run (50% off)');
    expect(line(text, model([prompt]), {})).toBe('$0.0001 per character of the prompt');
  });

  it('says when only the end of the run tells the price', () => {
    const usage = [row('reported-price', 0)];
    expect(line(usage, model(), {}, {})).toBe('Billed by usage when the run ends (2 runs)');
    expect(line(usage, model([], { estimatedCostUsd: 0.02 }), {}, {})).toBe('About $0.04 (2 runs), billed by usage');
    expect(line(NANO, model(), { resolution: '8K' })).toBe('Billed by the time the run takes');
    expect(line([], model([], { pricing: '~$0.02 per run (estimated)' }), {})).toBe('About $0.02');
    expect(line([], model(), {})).toBe('Price on the model page');
  });

  it('takes the discount off and names it', () => {
    const offer = (discountPercent: number) => model([prompt], { discountPercent, estimatedCostUsd: 0.02 });
    expect(quote({ prices: NANO, detail: offer(50), runs: [{ resolution: '1K' }] })).toEqual({
      amount: 0.0335,
      line: '$0.034 for this run (50% off)',
    });
    expect(line(NANO, offer(100), {}, {}, {})).toBe('Free (3 runs) (100% off)');
    expect(line([row('reported-price', 0)], offer(50), {})).toBe('About $0.01 (50% off), billed by usage');
    expect(line([row('per-input-video-second', 0.02)], offer(50), {})).toBe(
      '$0.01 per second of input video (50% off)',
    );
  });
});
