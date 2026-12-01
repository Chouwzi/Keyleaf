import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type E2eStage = 'm1-baseline' | 'm7-integrated';
export type E2eWebMode = 'dev' | 'preview';
export type E2eLiveAiMode = 'auto' | '1' | '0';

export interface E2eConfig {
  stage: E2eStage;
  webUrl: string | undefined;
  appRoot: string;
  androidRoot: string;
  webPort: number;
  webMode: E2eWebMode;
  aiBaseUrl: string;
  aiApiKey: string;
  liveModel: string;
  consolidatorModel: string;
  liveAiMode: E2eLiveAiMode;
}

export const E2E_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

export function readE2eConfig(): E2eConfig {
  const rawStage = process.env.E2E_STAGE?.trim() || 'm1-baseline';
  if (rawStage !== 'm1-baseline' && rawStage !== 'm7-integrated') {
    throw new Error(
      `Invalid E2E_STAGE="${rawStage}". Expected "m1-baseline" or "m7-integrated".`,
    );
  }

  const webUrl = process.env.E2E_WEB_URL?.trim() || undefined;
  const appRoot = path.resolve(
    E2E_ROOT,
    process.env.E2E_APP_ROOT?.trim() || '../../web-canvas',
  );
  const androidRoot = path.resolve(
    E2E_ROOT,
    process.env.E2E_ANDROID_ROOT?.trim() || '../../android-app',
  );

  const rawPort = process.env.E2E_PORT?.trim() || '4175';
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid E2E_PORT="${rawPort}". Expected integer 1..65535.`);
  }
  const webPort = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    throw new Error(`Invalid E2E_PORT="${rawPort}". Expected integer 1..65535.`);
  }

  const rawMode = process.env.E2E_WEB_MODE?.trim() || 'dev';
  if (rawMode !== 'dev' && rawMode !== 'preview') {
    throw new Error(
      `Invalid E2E_WEB_MODE="${rawMode}". Expected "dev" or "preview".`,
    );
  }

  const aiBaseUrl = (
    process.env.E2E_AI_BASE_URL?.trim() || 'http://127.0.0.1:8045/v1'
  ).replace(/\/+$/, '');
  const aiApiKey = process.env.E2E_AI_API_KEY?.trim() || 'sk-test';
  const liveModel =
    process.env.E2E_AI_LIVE_MODEL?.trim() || 'gemini-4-hydrogen-low';
  const consolidatorModel =
    process.env.E2E_AI_CONSOLIDATOR_MODEL?.trim() ||
    'gemini-4-hydrogen-medium';

  const rawLiveAi = process.env.E2E_LIVE_AI?.trim() || 'auto';
  if (rawLiveAi !== 'auto' && rawLiveAi !== '1' && rawLiveAi !== '0') {
    throw new Error(
      `Invalid E2E_LIVE_AI="${rawLiveAi}". Expected "auto", "1", or "0".`,
    );
  }

  return {
    stage: rawStage,
    webUrl,
    appRoot,
    androidRoot,
    webPort,
    webMode: rawMode,
    aiBaseUrl,
    aiApiKey,
    liveModel,
    consolidatorModel,
    liveAiMode: rawLiveAi,
  };
}
