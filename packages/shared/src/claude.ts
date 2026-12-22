import Anthropic from '@anthropic-ai/sdk';

/**
 * Thin wrapper around the Anthropic SDK for calling Claude. Model and API
 * key come from CLAUDE_MODEL/CLAUDE_API_TOKEN (no fixed default for
 * either) unless overridden via the constructor.
 */

export interface ClaudeServiceOptions {
  apiKey?: string;
  model?: string;
}

export type ClaudeImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export interface ClaudeMessageOptions {
  maxTokens?: number;
  system?: string;
  /** Controls thinking depth (`output_config.effort`). Omit to use the model's own default. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** When set, sends the prompt alongside this image instead of as plain text. */
  image?: { mediaType: ClaudeImageMediaType; data: string };
}

export class ClaudeService {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(options: ClaudeServiceOptions = {}) {
    const apiKey = options.apiKey ?? process.env.CLAUDE_API_TOKEN;
    const model = options.model ?? process.env.CLAUDE_MODEL;

    if (!apiKey) {
      throw new Error('CLAUDE_API_TOKEN is not set.');
    }
    if (!model) {
      throw new Error('CLAUDE_MODEL is not set.');
    }

    this.client = new Anthropic({ apiKey });
    this.model = model;
  }

  async sendMessage(prompt: string, options: ClaudeMessageOptions = {}): Promise<string> {
    const content = options.image
      ? [
          {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: options.image.mediaType, data: options.image.data },
          },
          { type: 'text' as const, text: prompt },
        ]
      : prompt;

    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: options.maxTokens ?? 16000,
      system: options.system,
      ...(options.effort ? { output_config: { effort: options.effort } } : {}),
      messages: [{ role: 'user', content }],
    });

    const textBlock = response.content.find((block) => block.type === 'text');
    return textBlock?.text ?? '';
  }
}
