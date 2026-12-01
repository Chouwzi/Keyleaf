import fs from 'node:fs';
import path from 'node:path';
import { readE2eConfig } from './env';

export const G4_BLOCK_TYPES = [
  'h1',
  'h2',
  'h3',
  'paragraph',
  'bullet',
  'numbered',
  'callout',
  'code',
  'math',
  'divider',
  'audio_bookmark',
] as const;

export const G4_CALLOUT_KINDS = [
  'definition',
  'warning',
  'exam_tip',
  'note',
] as const;

export const G4_OP_NAMES = [
  'append_block',
  'insert_after',
  'append_lines',
  'update_block',
  'retract_block',
] as const;

export type G4BlockType = (typeof G4_BLOCK_TYPES)[number];
export type G4CalloutKind = (typeof G4_CALLOUT_KINDS)[number];
export type G4OpName = (typeof G4_OP_NAMES)[number];

export interface G4Replacement {
  type: G4BlockType;
  content_md: string;
  code_lang?: string | null;
  callout_kind?: G4CalloutKind | null;
}

export interface G4PatchOp {
  op: G4OpName;
  temp_id?: string | null;
  target_id?: string | null;
  after_id?: string | null;
  type?: G4BlockType | null;
  content_md?: string | null;
  code_lang?: string | null;
  callout_kind?: G4CalloutKind | null;
  reason?: string | null;
  replacement?: G4Replacement | null;
}

export interface G4ResponsePayload {
  verbatim_heard?: string;
  raw_transcript?: string;
  no_lecture_content: boolean;
  ops: G4PatchOp[];
}

export interface AiModelInfo {
  id: string;
  maxOutputTokens?: number;
  supportsAudioOgg: boolean;
  supportsAudioWav: boolean;
}

export interface AiCallResult {
  status: number;
  latencyMs: number;
  model: string;
  rawContent: string;
  parsed: G4ResponsePayload;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    reasoning_tokens?: number;
  };
}

export class AiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly latencyMs: number,
  ) {
    super(`AI endpoint HTTP ${status} after ${latencyMs}ms: ${body.slice(0, 300)}`);
    this.name = 'AiHttpError';
  }
}

const BLOCK_TYPE_SET = new Set<string>(G4_BLOCK_TYPES);
const CALLOUT_KIND_SET = new Set<string>(G4_CALLOUT_KINDS);
const OP_NAME_SET = new Set<string>(G4_OP_NAMES);

const LIVE_G4_SYSTEM_PROMPT = `You are a real-time lecture note-taker. Listen to the audio clip and return ONLY a single valid JSON object matching this schema:
{
  "verbatim_heard": "string (exact transcript of speech, empty string if no speech)",
  "no_lecture_content": boolean,
  "ops": [
    {
      "op": "append_block | insert_after | append_lines | update_block | retract_block",
      "temp_id": "optional string",
      "target_id": "optional existing block id",
      "after_id": "optional anchor block id",
      "type": "h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider | audio_bookmark",
      "content_md": "string",
      "code_lang": "optional string",
      "callout_kind": "optional definition | warning | exam_tip | note",
      "reason": "optional string",
      "replacement": { "type": "...", "content_md": "...", "code_lang": "..." }
    }
  ]
}
If the audio has no speech or no lecture content, return {"verbatim_heard": "", "no_lecture_content": true, "ops": []}.
If the speaker explicitly corrects or backtracks on a prior block in context, emit update_block or retract_block referencing its target_id.`;

const CONSOLIDATOR_G4_SYSTEM_PROMPT = `You are an academic note consolidator. Given draft note blocks in JSON, merge or refine them into concise, well-structured lecture blocks. Return ONLY a single valid JSON object matching this schema:
{
  "verbatim_heard": "",
  "no_lecture_content": false,
  "ops": [
    {
      "op": "update_block | retract_block | append_block",
      "target_id": "existing draft block id (required for update_block and retract_block)",
      "type": "h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math",
      "content_md": "updated or new markdown content",
      "reason": "optional short reason for retract_block"
    }
  ]
}`;

export function repairTrailingCommas(jsonText: string): string {
  let out = '';
  let inString = false;

  for (let i = 0; i < jsonText.length; i++) {
    const ch = jsonText[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < jsonText.length) {
          out += jsonText[++i]!;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (
        j < jsonText.length &&
        (jsonText[j] === ' ' ||
          jsonText[j] === '\t' ||
          jsonText[j] === '\r' ||
          jsonText[j] === '\n')
      ) {
        j++;
      }
      const next = j < jsonText.length ? jsonText[j] : '';
      if (next === '}' || next === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function canParseJson(candidate: string): boolean {
  try {
    JSON.parse(candidate);
    return true;
  } catch {
    try {
      JSON.parse(repairTrailingCommas(candidate));
      return true;
    } catch {
      return false;
    }
  }
}

function extractBalancedJsonObjects(text: string, startFrom = 0): string[] {
  const results: string[] = [];
  let inString = false;
  let depth = 0;
  let objStart = -1;

  for (let i = startFrom; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) {
        objStart = i;
      }
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && objStart !== -1) {
          results.push(text.slice(objStart, i + 1));
          objStart = -1;
        }
      }
    }
  }

  return results;
}

export function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();

  // 1. Search for any fenced JSON block first (even when followed by trailing prose with {...})
  const fenceRegex = /```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```/gi;
  const fencedMatches = Array.from(trimmed.matchAll(fenceRegex));

  for (const match of fencedMatches) {
    const candidate = (match[1] ?? '').trim();
    if (candidate && canParseJson(candidate)) {
      return candidate;
    }
  }

  // Handle nested ```lang ... ``` inside JSON strings within a fenced block
  const openFenceRegex = /```(?:json)?\s*(?:\r?\n|$)/gi;
  for (const openMatch of trimmed.matchAll(openFenceRegex)) {
    const afterOpen = (openMatch.index ?? 0) + openMatch[0].length;
    const objects = extractBalancedJsonObjects(trimmed, afterOpen);
    for (const obj of objects) {
      if (canParseJson(obj)) {
        return obj.trim();
      }
    }
  }

  if (fencedMatches.length > 0) {
    for (const match of fencedMatches) {
      const candidate = (match[1] ?? '').trim();
      if (candidate.startsWith('{')) {
        return candidate;
      }
    }
  }

  // 2. Fall back to balanced-brace { ... } JSON object extraction (not firstBrace..lastBrace)
  const balancedObjects = extractBalancedJsonObjects(trimmed);
  for (const obj of balancedObjects) {
    if (canParseJson(obj)) {
      return obj.trim();
    }
  }
  if (balancedObjects[0]) {
    return balancedObjects[0].trim();
  }

  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateG4Payload(value: unknown): {
  valid: boolean;
  errors: string[];
  normalized?: G4ResponsePayload;
} {
  const errors: string[] = [];
  if (!isPlainRecord(value)) {
    return { valid: false, errors: ['Root G4 payload must be a JSON object'] };
  }

  const hasVerbatim = typeof value.verbatim_heard === 'string';
  const hasRaw = typeof value.raw_transcript === 'string';
  if (!hasVerbatim && !hasRaw) {
    errors.push('Missing string "verbatim_heard" (or "raw_transcript" alias)');
  }

  if (typeof value.no_lecture_content !== 'boolean') {
    errors.push('"no_lecture_content" must be a boolean');
  }

  if (!Array.isArray(value.ops)) {
    errors.push('"ops" must be an array');
    return { valid: false, errors };
  }

  value.ops.forEach((rawOp, idx) => {
    const prefix = `ops[${idx}]`;
    if (!isPlainRecord(rawOp)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    const opName = rawOp.op;
    if (typeof opName !== 'string' || !OP_NAME_SET.has(opName)) {
      errors.push(`${prefix}.op "${String(opName)}" is not a valid G4 operation`);
      return;
    }

    if (rawOp.callout_kind !== undefined && rawOp.callout_kind !== null) {
      if (typeof rawOp.callout_kind !== 'string' || !CALLOUT_KIND_SET.has(rawOp.callout_kind)) {
        errors.push(`${prefix}.callout_kind "${String(rawOp.callout_kind)}" is invalid`);
      }
    }

    const validateReplacement = (rep: unknown) => {
      if (!isPlainRecord(rep)) {
        errors.push(`${prefix}.replacement must be an object`);
        return;
      }
      if (typeof rep.type !== 'string' || !BLOCK_TYPE_SET.has(rep.type)) {
        errors.push(`${prefix}.replacement.type "${String(rep.type)}" is invalid`);
      }
      if (typeof rep.content_md !== 'string') {
        errors.push(`${prefix}.replacement.content_md must be a string`);
      }
      if (rep.callout_kind !== undefined && rep.callout_kind !== null) {
        if (typeof rep.callout_kind !== 'string' || !CALLOUT_KIND_SET.has(rep.callout_kind)) {
          errors.push(`${prefix}.replacement.callout_kind "${String(rep.callout_kind)}" is invalid`);
        }
      }
    };

    switch (opName as G4OpName) {
      case 'append_block':
        if (typeof rawOp.type !== 'string' || !BLOCK_TYPE_SET.has(rawOp.type)) {
          errors.push(`${prefix}.type "${String(rawOp.type)}" is invalid for append_block`);
        }
        if (typeof rawOp.content_md !== 'string') {
          errors.push(`${prefix}.content_md must be a string for append_block`);
        }
        break;
      case 'insert_after':
        if (!isNonEmptyString(rawOp.after_id)) {
          errors.push(`${prefix}.after_id must be a non-empty string for insert_after`);
        }
        if (typeof rawOp.type !== 'string' || !BLOCK_TYPE_SET.has(rawOp.type)) {
          errors.push(`${prefix}.type "${String(rawOp.type)}" is invalid for insert_after`);
        }
        if (typeof rawOp.content_md !== 'string') {
          errors.push(`${prefix}.content_md must be a string for insert_after`);
        }
        break;
      case 'append_lines':
        if (!isNonEmptyString(rawOp.target_id)) {
          errors.push(`${prefix}.target_id must be a non-empty string for append_lines`);
        }
        if (typeof rawOp.content_md !== 'string') {
          errors.push(`${prefix}.content_md must be a string for append_lines`);
        }
        break;
      case 'update_block':
        if (!isNonEmptyString(rawOp.target_id)) {
          errors.push(`${prefix}.target_id must be a non-empty string for update_block`);
        }
        if (rawOp.type !== undefined && rawOp.type !== null) {
          if (typeof rawOp.type !== 'string' || !BLOCK_TYPE_SET.has(rawOp.type)) {
            errors.push(`${prefix}.type "${String(rawOp.type)}" is invalid for update_block`);
          }
        }
        if (rawOp.replacement !== undefined && rawOp.replacement !== null) {
          validateReplacement(rawOp.replacement);
        } else if (typeof rawOp.content_md !== 'string') {
          errors.push(`${prefix} requires string "content_md" or valid "replacement" for update_block`);
        }
        break;
      case 'retract_block':
        if (!isNonEmptyString(rawOp.target_id)) {
          errors.push(`${prefix}.target_id must be a non-empty string for retract_block`);
        }
        if (rawOp.replacement !== undefined && rawOp.replacement !== null) {
          validateReplacement(rawOp.replacement);
        }
        break;
    }
  });

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalized: value as unknown as G4ResponsePayload,
  };
}

function isTransientTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export class AiTestClient {
  public readonly baseUrl: string;
  public readonly apiKey: string;
  public readonly liveModel: string;
  public readonly consolidatorModel: string;
  public readonly timeoutMs: number;
  public readonly timeoutRetries: number;

  constructor(
    config: Partial<{
      baseUrl: string;
      apiKey: string;
      liveModel: string;
      consolidatorModel: string;
      timeoutMs: number;
      timeoutRetries: number;
    }> = {},
  ) {
    const envCfg = readE2eConfig();
    this.baseUrl = (config.baseUrl ?? envCfg.aiBaseUrl).replace(/\/+$/, '');
    this.apiKey = config.apiKey ?? envCfg.aiApiKey;
    this.liveModel = config.liveModel ?? envCfg.liveModel;
    this.consolidatorModel = config.consolidatorModel ?? envCfg.consolidatorModel;
    this.timeoutMs = config.timeoutMs ?? 55_000;
    this.timeoutRetries = Math.max(0, config.timeoutRetries ?? 1);
  }

  async checkModels(opts: { timeoutRetries?: number } = {}): Promise<AiModelInfo[]> {
    const maxRetries = Math.max(0, opts.timeoutRetries ?? this.timeoutRetries);
    let bodyText = '';
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const start = Date.now();
      try {
        const res = await fetch(`${this.baseUrl}/models`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const latencyMs = Date.now() - start;
        bodyText = await res.text();
        if (!res.ok) {
          throw new AiHttpError(res.status, bodyText, latencyMs);
        }
        break;
      } catch (err) {
        if (isTransientTimeoutError(err) && attempt < maxRetries) {
          continue;
        }
        throw err;
      }
    }

    const parsed = JSON.parse(bodyText) as {
      data?: Array<{
        id?: string;
        max_output_tokens?: number;
        supported_mime_types?: Record<string, boolean>;
      }>;
    };

    const models = Array.isArray(parsed.data) ? parsed.data : [];
    return models.map((m) => ({
      id: String(m.id ?? ''),
      maxOutputTokens: m.max_output_tokens,
      supportsAudioOgg: m.supported_mime_types?.['audio/ogg'] === true,
      supportsAudioWav: m.supported_mime_types?.['audio/wav'] === true,
    }));
  }

  async sendAudioChunk(
    audioPath: string,
    opts: {
      model?: string;
      priorContext?: string;
      glossaryHint?: string;
      startMs?: number;
      endMs?: number;
      maxTokens?: number;
      format?: 'ogg' | 'wav';
      apiKeyOverride?: string;
      timeoutRetries?: number;
    } = {},
  ): Promise<AiCallResult> {
    const bytes = fs.readFileSync(audioPath);
    const b64 = bytes.toString('base64');
    const inferredFormat: 'ogg' | 'wav' =
      opts.format ?? (path.extname(audioPath).toLowerCase() === '.wav' ? 'wav' : 'ogg');
    const model = opts.model ?? this.liveModel;

    const contextParts: string[] = [];
    if (opts.glossaryHint) {
      contextParts.push(`Topic keywords: ${opts.glossaryHint}`);
    }
    if (opts.startMs !== undefined || opts.endMs !== undefined) {
      contextParts.push(
        `Audio segment range: ${opts.startMs ?? 0}ms..${opts.endMs ?? 0}ms`,
      );
    }
    if (opts.priorContext) {
      contextParts.push(`Existing prior blocks:\n${opts.priorContext}`);
    }
    contextParts.push('Transcribe and structure the attached audio clip as G4 JSON.');

    return await this.postChatCompletion({
      model,
      apiKey: opts.apiKeyOverride ?? this.apiKey,
      maxTokens: opts.maxTokens ?? 4096,
      timeoutRetries: opts.timeoutRetries,
      messages: [
        { role: 'system', content: LIVE_G4_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: contextParts.join('\n\n') },
            {
              type: 'input_audio',
              input_audio: {
                data: b64,
                format: inferredFormat,
              },
            },
          ],
        },
      ],
    });
  }

  async consolidateDrafts(
    drafts: Array<{ id: string; type: string; content_md: string }>,
    opts: {
      model?: string;
      glossaryHint?: string;
      maxTokens?: number;
      timeoutRetries?: number;
    } = {},
  ): Promise<AiCallResult> {
    const model = opts.model ?? this.consolidatorModel;
    const promptLines = [
      opts.glossaryHint ? `Topic keywords: ${opts.glossaryHint}` : null,
      'Consolidate these draft lecture blocks into structured G4 JSON ops:',
      JSON.stringify(drafts, null, 2),
    ].filter(Boolean);

    return await this.postChatCompletion({
      model,
      apiKey: this.apiKey,
      maxTokens: opts.maxTokens ?? 4096,
      timeoutRetries: opts.timeoutRetries,
      messages: [
        { role: 'system', content: CONSOLIDATOR_G4_SYSTEM_PROMPT },
        { role: 'user', content: promptLines.join('\n\n') },
      ],
    });
  }

  private async postChatCompletion(req: {
    model: string;
    apiKey: string;
    maxTokens: number;
    messages: unknown[];
    timeoutRetries?: number;
  }): Promise<AiCallResult> {
    const maxRetries = Math.max(0, req.timeoutRetries ?? this.timeoutRetries);
    let status = 200;
    let latencyMs = 0;
    let bodyText = '';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const start = Date.now();
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${req.apiKey}`,
          },
          body: JSON.stringify({
            model: req.model,
            max_tokens: req.maxTokens,
            temperature: 0,
            messages: req.messages,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        latencyMs = Date.now() - start;
        status = res.status;
        bodyText = await res.text();
        if (!res.ok) {
          throw new AiHttpError(res.status, bodyText, latencyMs);
        }
        break;
      } catch (err) {
        if (isTransientTimeoutError(err) && attempt < maxRetries) {
          continue;
        }
        throw err;
      }
    }

    const payload = JSON.parse(bodyText) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const rawContent = payload.choices?.[0]?.message?.content ?? '';
    const cleaned = stripMarkdownFences(rawContent);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch {
      parsedJson = JSON.parse(repairTrailingCommas(cleaned));
    }

    const validation = validateG4Payload(parsedJson);
    if (!validation.valid || !validation.normalized) {
      throw new Error(
        `Invalid G4 response payload (${validation.errors.join('; ')}): ${cleaned.slice(0, 400)}`,
      );
    }

    return {
      status,
      latencyMs,
      model: payload.model ?? req.model,
      rawContent,
      parsed: validation.normalized,
      usage: payload.usage
        ? {
            prompt_tokens: payload.usage.prompt_tokens,
            completion_tokens: payload.usage.completion_tokens,
            reasoning_tokens: payload.usage.completion_tokens_details?.reasoning_tokens,
          }
        : undefined,
    };
  }
}
