import { expect, type Page } from '@playwright/test';
import type {
  AppTheme,
  KotlinToWebMessage,
  WebMessageType,
  WebToKotlinMessage,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';

interface E2eWindowHooks extends Window {
  __e2eInitInstalled?: boolean;
  __e2eNativeDialogCalls?: string[];
  __e2eOutboundMessages?: WebToKotlinMessage[];
  __e2eCapturedPorts?: MessagePort[];
  __keyleafNative?: {
    postMessage: (raw: string) => void;
  };
  __keyleafHostLink?: {
    postMessage: (raw: string) => void;
    addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
    removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  };
  __keyleafMock?: {
    pushKotlinMessage?: (envelope: KotlinToWebMessage) => void;
  };
  __KEYLEAF_BRIDGE_MOCK__?: {
    dispatch?: (envelope: KotlinToWebMessage) => void;
  };
}

export class BridgeDriver {
  private initInstalled = false;

  constructor(private readonly page: Page) {}

  async installTransportTap(): Promise<void> {
    if (this.initInstalled) return;
    this.initInstalled = true;

    await this.page.addInitScript(() => {
      const w = window as unknown as E2eWindowHooks;
      if (w.__e2eInitInstalled) return;
      w.__e2eInitInstalled = true;
      w.__e2eNativeDialogCalls = [];
      w.__e2eOutboundMessages = [];
      w.__e2eCapturedPorts = [];

      const recordOutbound = (raw: unknown) => {
        let parsed: unknown = raw;
        if (typeof raw === 'string') {
          try {
            parsed = JSON.parse(raw);
          } catch {
            return;
          }
        }
        if (
          parsed &&
          typeof parsed === 'object' &&
          'type' in parsed &&
          'payload' in parsed &&
          typeof (parsed as { type: unknown }).type === 'string'
        ) {
          w.__e2eOutboundMessages!.push(parsed as WebToKotlinMessage);
        }
      };

      const wrapDialog = (name: 'alert' | 'confirm' | 'prompt', fallback: unknown) => {
        Object.defineProperty(window, name, {
          configurable: true,
          writable: true,
          value: (message?: unknown) => {
            w.__e2eNativeDialogCalls!.push(`${name}:${String(message ?? '')}`);
            return fallback;
          },
        });
      };

      wrapDialog('alert', undefined);
      wrapDialog('confirm', false);
      wrapDialog('prompt', null);

      if (!w.__keyleafNative) {
        w.__keyleafNative = {
          postMessage: (raw: string) => {
            recordOutbound(raw);
          },
        };
      }

      const origWindowPostMessage = window.postMessage.bind(window);
      window.postMessage = function (
        message: unknown,
        targetOriginOrOptions?: string | WindowPostMessageOptions,
        transfer?: Transferable[],
      ) {
        recordOutbound(message);
        if (typeof targetOriginOrOptions === 'string') {
          return origWindowPostMessage(message, targetOriginOrOptions, transfer);
        }
        return origWindowPostMessage(message, targetOriginOrOptions);
      } as typeof window.postMessage;

      if (typeof MessagePort !== 'undefined') {
        const origPortPost = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (
          this: MessagePort,
          message: unknown,
          transfer?: Transferable[] | StructuredSerializeOptions,
        ) {
          if (!w.__e2eCapturedPorts!.includes(this)) {
            w.__e2eCapturedPorts!.push(this);
          }
          recordOutbound(message);
          return origPortPost.call(this, message, transfer as StructuredSerializeOptions);
        };
      }
    });
  }

  async open(urlPath = '/'): Promise<void> {
    await this.installTransportTap();
    await this.page.goto(urlPath, { waitUntil: 'domcontentloaded' });
    await this.page.waitForFunction(() => {
      const root = document.getElementById('root');
      return Boolean(root && root.childElementCount > 0);
    });
    await this.page.waitForLoadState('networkidle');
  }

  async injectEnvelope(envelope: KotlinToWebMessage): Promise<void> {
    await this.page.evaluate((env) => {
      const w = window as unknown as E2eWindowHooks;
      if (w.__KEYLEAF_BRIDGE_MOCK__?.dispatch) {
        w.__KEYLEAF_BRIDGE_MOCK__.dispatch(env);
        return;
      }

      if (w.__keyleafMock?.pushKotlinMessage) {
        w.__keyleafMock.pushKotlinMessage(env);
        return;
      }

      if (w.__e2eCapturedPorts && w.__e2eCapturedPorts.length > 0) {
        const serialized = JSON.stringify(env);
        for (const port of w.__e2eCapturedPorts) {
          port.dispatchEvent(new MessageEvent('message', { data: serialized }));
        }
      }

      window.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify(env),
          origin: window.location.origin,
        }),
      );
    }, envelope);
  }

  async drainOutbound(): Promise<WebToKotlinMessage[]> {
    return await this.page.evaluate(() => {
      const w = window as unknown as E2eWindowHooks;
      const items = w.__e2eOutboundMessages ?? [];
      w.__e2eOutboundMessages = [];
      return items;
    });
  }

  async waitForOutbound<K extends WebMessageType>(
    type: K,
    timeoutMs = 5_000,
  ): Promise<Extract<WebToKotlinMessage, { type: K }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.page.evaluate((targetType) => {
        const w = window as unknown as E2eWindowHooks;
        const list = w.__e2eOutboundMessages ?? [];
        const idx = list.findIndex((m) => m.type === targetType);
        if (idx === -1) return null;
        const [item] = list.splice(idx, 1);
        return item ?? null;
      }, type);

      if (found) {
        return found as Extract<WebToKotlinMessage, { type: K }>;
      }
      await this.page.waitForTimeout(50);
    }
    throw new Error(`Timed out waiting ${timeoutMs}ms for outbound bridge message "${type}"`);
  }

  async getTheme(): Promise<AppTheme> {
    const attr = await this.page.locator('html').getAttribute('data-theme');
    if (attr !== 'light' && attr !== 'dark') {
      throw new Error(`Expected html[data-theme] to be "light" or "dark", got "${attr}"`);
    }
    return attr;
  }

  async setTheme(theme: AppTheme): Promise<void> {
    const current = await this.getTheme();
    if (current === theme) return;

    const segmentedGroup = this.page.locator('[role="radiogroup"], [role="tablist"]');
    const segOption = segmentedGroup
      .getByRole('radio', { name: new RegExp(`^${theme}$`, 'i') })
      .or(segmentedGroup.getByRole('tab', { name: new RegExp(`^${theme}$`, 'i') }))
      .first();

    if (await segOption.isVisible().catch(() => false)) {
      await segOption.click();
    } else {
      const toggle = this.page
        .locator('button[aria-label*="mode" i]')
        .first();
      await expect(toggle).toBeVisible();
      await toggle.click();
    }

    await expect(this.page.locator('html')).toHaveAttribute('data-theme', theme);
  }

  async toggleThemeUi(): Promise<AppTheme> {
    const current = await this.getTheme();
    const expectedNext: AppTheme = current === 'light' ? 'dark' : 'light';
    await this.setTheme(expectedNext);
    return expectedNext;
  }

  async createCourseUi(opts: {
    title: string;
    colorLabel?: string;
    topicKeywords?: string;
  }): Promise<void> {
    const newCourseBtn = this.page
      .getByRole('button', { name: /New Course/i })
      .first();
    await expect(newCourseBtn).toBeVisible();
    await newCourseBtn.click();

    const dialog = this.page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/Course Name/i).fill(opts.title);

    if (opts.colorLabel) {
      await dialog
        .getByRole('radio', { name: new RegExp(opts.colorLabel, 'i') })
        .or(dialog.getByRole('button', { name: new RegExp(opts.colorLabel, 'i') }))
        .first()
        .click();
    }
    if (opts.topicKeywords !== undefined) {
      await dialog.getByLabel(/Topic Keywords/i).fill(opts.topicKeywords);
    }
    await dialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.createCourse }).click();
    await expect(dialog).toBeHidden();
  }

  async selectCourseUi(title: string): Promise<void> {
    await this.page.getByRole('button', { name: new RegExp(title, 'i') }).first().click();
  }

  async startLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.startLecture })
      .first()
      .click();
  }

  async pauseLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.pause })
      .first()
      .click();
  }

  async resumeLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.resume })
      .first()
      .click();
  }

  async endLectureUi(confirm = true): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.end, exact: true })
      .first()
      .click();
    const alertDialog = this.page.getByRole('alertdialog');
    if (await alertDialog.isVisible().catch(() => false)) {
      if (confirm) {
        await alertDialog
          .getByRole('button', { name: APPROVED_CONTROL_TEXT.endLectureConfirmAction, exact: true })
          .click();
      } else {
        await alertDialog
          .getByRole('button', { name: APPROVED_CONTROL_TEXT.keepRecording, exact: true })
          .click();
      }
      await expect(alertDialog).toBeHidden();
    }
  }

  async setEditorModeUi(mode: 'Read' | 'Edit'): Promise<void> {
    const toggleBtn = this.page.locator(
      '[data-testid="edit-notes-toggle"], [data-testid="mobile-edit-toggle"]',
    ).first();
    if (await toggleBtn.isVisible().catch(() => false)) {
      const pressed = (await toggleBtn.getAttribute('aria-pressed')) === 'true';
      const wantEditing = mode === 'Edit';
      if (pressed !== wantEditing) {
        await toggleBtn.click();
      }
      return;
    }
    await this.page.getByRole('tab', { name: mode }).or(
      this.page.getByRole('radio', { name: mode }),
    ).first().click();
  }

  async openSettingsUi(): Promise<void> {
    await this.page.getByRole('button', { name: /^Settings$/i }).first().click();
    await expect(this.page.getByRole('dialog')).toBeVisible();
  }

  async saveSettingsUi(
    fields: Partial<{
      serverAddress: string;
      accessKey: string;
      fastMode: string;
      deepMode: string;
    }>,
  ): Promise<void> {
    const dialog = this.page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    if (fields.serverAddress !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.serverAddressLabel).fill(fields.serverAddress);
    }
    if (fields.accessKey !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.accessKeyLabel).fill(fields.accessKey);
    }
    if (fields.fastMode !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.fastNoteModeLabel).fill(fields.fastMode);
    }
    if (fields.deepMode !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.deepSummaryModeLabel).fill(fields.deepMode);
    }
    await dialog.getByRole('button', { name: /^Save$/i }).click();
    await expect(dialog).toBeHidden();
  }

  async testConnectionUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.testConnection })
      .click();
  }

  async searchNotesUi(query: string): Promise<void> {
    const input = this.page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder);
    await expect(input).toBeVisible();
    await input.fill(query);
  }

  async tapTimestampUi(mmss: string): Promise<void> {
    const escaped = mmss.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await this.page
      .locator('.ProseMirror')
      .getByRole('button', { name: new RegExp(`Play audio from ${escaped}|^${escaped}$`) })
      .first()
      .click();
  }

  async clickJumpToLiveUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive })
      .click();
  }

  async exportNotesUi(action: 'Copy Notes' | 'Save Note File'): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.exportButton })
      .click();
    await this.page.getByRole('menuitem', { name: action }).or(
      this.page.getByRole('button', { name: action }),
    ).first().click();
  }
}
