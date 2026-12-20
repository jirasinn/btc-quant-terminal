export type WebhookEventKind =
  | 'TEST'
  | 'POSITION_OPENED'
  | 'TRAIL_LOCKED'
  | 'POSITION_CLOSED'
  | 'CIRCUIT_BREAKER'
  | 'DAILY_SUMMARY'
  // reviews#57/#64: stale bar data, recovery, and signals that were seen but not taken
  | 'SYSTEM_WARNING';

export interface WebhookField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface WebhookAlertPayload {
  event: WebhookEventKind;
  title: string;
  description: string;
  color: 'good' | 'gold' | 'bad' | 'blue';
  fields?: WebhookField[];
  /**
   * Where the money in this alert lives (e.g. position.venue; several venues for a cross-venue lock).
   * Defaults to the active execution mode.
   */
  venue?: string | readonly string[];
  /** Rendered venue label, stamped by TradingService.dispatchAlert (owner-copy.util getVenueLabel). */
  venueLabelTh?: string;
}

const DISCORD_COLORS: Record<WebhookAlertPayload['color'], number> = {
  good: 0x2d7a57,
  gold: 0xf7931a,
  bad: 0xb4442f,
  blue: 0x3a5a8c,
};

const LINE_HEX_COLORS: Record<WebhookAlertPayload['color'], string> = {
  good: '#2D7A57',
  gold: '#F7931A',
  bad: '#B4442F',
  blue: '#3A5A8C',
};

export const LINE_PUSH_API_URL = 'https://api.line.me/v2/bot/message/push';
export const DEFAULT_LINE_BRIDGE_URL = 'http://127.0.0.1:8081/api/notify';

export function resolveLineBridgeUrl(): string {
  return process.env.LINE_BRIDGE_URL?.trim() || DEFAULT_LINE_BRIDGE_URL;
}

export function resolveNotifyApiKey(stored: string | null | undefined): string {
  return process.env.NOTIFY_API_KEY?.trim() || stored?.trim() || '';
}

export function maskWebhookUrl(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const u = new URL(url.trim());
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '(invalid URL)';
  }
}

export function isDiscordWebhookUrl(url: string): boolean {
  return /^https:\/\/(ptb\.|canary\.)?(discord|discordapp)\.com\/api\/webhooks\//i.test(
    url.trim(),
  );
}

function truncateRunes(input: string, maxChars = 400): string {
  const chars = Array.from(input);
  return chars.length <= maxChars ? input : chars.slice(0, maxChars).join('');
}

export function buildLineBridgeBody(
  toUserId: string | null | undefined,
  alert: WebhookAlertPayload,
): Record<string, unknown> {
  return {
    ...(toUserId?.trim() ? { toUserId: toUserId.trim() } : {}),
    event: alert.event,
    title: alert.title,
    description: alert.description,
    color: alert.color,
    fields: (alert.fields ?? []).map((f) => ({ name: f.name, value: f.value })),
  };
}

export function buildLineFlexPushBody(
  toUserId: string,
  alert: WebhookAlertPayload,
): Record<string, unknown> {
  const accent = LINE_HEX_COLORS[alert.color] ?? '#F7931A';
  const contents: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `BTC QUANT · ${alert.event}${alert.venueLabelTh ? ` · ${alert.venueLabelTh}` : ''}`,
      weight: 'bold',
      size: 'xs',
      color: accent,
    },
    {
      type: 'text',
      text: alert.title,
      weight: 'bold',
      size: 'lg',
      color: '#1D1F22',
      wrap: true,
    },
  ];

  if (alert.description) {
    contents.push({
      type: 'text',
      text: alert.description,
      size: 'sm',
      color: '#5D6166',
      wrap: true,
    });
  }

  if (alert.fields && alert.fields.length > 0) {
    contents.push({ type: 'separator', margin: 'md', color: '#DDDCD5' });
    for (const f of alert.fields) {
      contents.push({
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          { type: 'text', text: f.name, size: 'xs', color: '#5D6166', flex: 2, wrap: true },
          {
            type: 'text',
            text: f.value,
            size: 'xs',
            weight: 'bold',
            color: '#1D1F22',
            align: 'end',
            flex: 3,
            wrap: true,
          },
        ],
      });
    }
  }

  const altText = truncateRunes(
    alert.description ? `${alert.title} — ${alert.description}` : alert.title,
    400,
  );

  return {
    to: toUserId.trim(),
    messages: [
      {
        type: 'flex',
        altText,
        contents: {
          type: 'bubble',
          body: {
            type: 'box',
            layout: 'vertical',
            spacing: 'sm',
            contents,
          },
        },
      },
    ],
  };
}

export function buildWebhookBody(url: string, alert: WebhookAlertPayload): Record<string, unknown> {
  const plainSummary = `${alert.title} — ${alert.description}`;

  if (isDiscordWebhookUrl(url)) {
    return {
      username: 'BTC Quant Bot',
      embeds: [
        {
          title: alert.title,
          description: alert.description,
          color: DISCORD_COLORS[alert.color],
          fields: (alert.fields ?? []).map((f) => ({
            name: f.name,
            value: f.value,
            inline: f.inline ?? true,
          })),
          footer: { text: `BTC Quant Terminal · ${alert.venueLabelTh ?? 'ไม่ทราบโหมด'}` },
          timestamp: new Date().toISOString(),
        },
      ],
    };
  }

  return {
    event: alert.event,
    text: plainSummary,
    content: plainSummary,
    title: alert.title,
    description: alert.description,
    fields: alert.fields ?? [],
    timestamp: new Date().toISOString(),
  };
}
