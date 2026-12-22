import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { create: createMock } };
  }),
}));

const { ClaudeService } = await import('./claude.js');

describe('ClaudeService', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    createMock.mockReset();
    process.env.CLAUDE_API_TOKEN = 'test-token';
    process.env.CLAUDE_MODEL = 'claude-opus-5-5';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('throws when CLAUDE_API_TOKEN is not set', () => {
    delete process.env.CLAUDE_API_TOKEN;

    expect(() => new ClaudeService()).toThrow('CLAUDE_API_TOKEN is not set.');
  });

  it('throws when CLAUDE_MODEL is not set', () => {
    delete process.env.CLAUDE_MODEL;

    expect(() => new ClaudeService()).toThrow('CLAUDE_MODEL is not set.');
  });

  it('sends the prompt to Claude and returns the text response', async () => {
    createMock.mockResolvedValue({
      content: [{ type: 'text', text: 'Hello back!' }],
    });

    const service = new ClaudeService();
    const result = await service.sendMessage('Hello Claude');

    expect(result).toBe('Hello back!');
    expect(createMock).toHaveBeenCalledWith({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: undefined,
      messages: [{ role: 'user', content: 'Hello Claude' }],
    });
  });

  it('passes through maxTokens and system options', async () => {
    createMock.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

    const service = new ClaudeService();
    await service.sendMessage('Hi', { maxTokens: 500, system: 'Be terse.' });

    expect(createMock).toHaveBeenCalledWith({
      model: 'claude-opus-5-5',
      max_tokens: 500,
      system: 'Be terse.',
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  it('returns an empty string when the response has no text block', async () => {
    createMock.mockResolvedValue({ content: [] });

    const service = new ClaudeService();
    const result = await service.sendMessage('Hi');

    expect(result).toBe('');
  });

  it('uses apiKey/model overrides from constructor options instead of env vars', async () => {
    delete process.env.CLAUDE_API_TOKEN;
    delete process.env.CLAUDE_MODEL;
    createMock.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

    const service = new ClaudeService({ apiKey: 'override-key', model: 'claude-sonnet-5-5' });
    await service.sendMessage('Hi');

    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-sonnet-5-5' }));
  });

  it('sends output_config.effort when the effort option is set', async () => {
    createMock.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

    const service = new ClaudeService();
    await service.sendMessage('Hi', { effort: 'medium' });

    expect(createMock).toHaveBeenCalledWith({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: undefined,
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  it('sends the prompt alongside an image as multimodal content when the image option is set', async () => {
    createMock.mockResolvedValue({ content: [{ type: 'text', text: 'ABC1234' }] });

    const service = new ClaudeService();
    const result = await service.sendMessage('Read the plate.', {
      image: { mediaType: 'image/jpeg', data: 'ZmFrZS1qcGVn' },
    });

    expect(result).toBe('ABC1234');
    expect(createMock).toHaveBeenCalledWith({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: undefined,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'ZmFrZS1qcGVn' } },
            { type: 'text', text: 'Read the plate.' },
          ],
        },
      ],
    });
  });
});
