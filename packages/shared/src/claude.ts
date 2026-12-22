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

export interface ClaudeMessageOptions {
  maxTokens?: number;
  system?: string;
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
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: options.maxTokens ?? 16000,
      system: options.system,
      messages: [{ role: 'user', content: prompt }],
    });

    const textBlock = response.content.find((block) => block.type === 'text');
    return textBlock?.text ?? '';
  }
}
