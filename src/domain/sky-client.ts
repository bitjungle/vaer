/**
 * Client for the vaer-sky service (astronomy computations with Skyfield and
 * Starplot), an internal sidecar on the Docker network.
 */

import { createWeatherError } from './error-handler.js';
import { logger } from './logger.js';

export class SkyClient {
  private readonly baseUrl: string;

  constructor(baseUrl: string, private readonly timeoutMs = 20000) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    logger.info('SkyClient initialized', { baseUrl: this.baseUrl });
  }

  /** POST JSON and parse a JSON response */
  async postJson<T>(path: string, body: unknown): Promise<T> {
    const response = await this.post(path, body);
    return (await response.json()) as T;
  }

  /** POST JSON and return a binary response (e.g. a PNG chart) */
  async postBinary(path: string, body: unknown): Promise<Buffer> {
    const response = await this.post(path, body);
    return Buffer.from(await response.arrayBuffer());
  }

  private async post(path: string, body: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      logger.error('Sky service request failed', {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      throw createWeatherError(
        'SKY_SERVICE_UNAVAILABLE',
        'The astronomy service is not reachable. Please try again later.'
      );
    }

    if (response.ok) return response;

    // 422: the request was understood but invalid (e.g. target below the
    // horizon); FastAPI puts the reason in "detail"
    const text = await response.text();
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      detail = typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed.detail);
    } catch {
      // not JSON; keep text
    }
    if (response.status === 422 || response.status === 400) {
      throw createWeatherError('INVALID_INPUT', detail);
    }
    logger.error('Sky service error', { path, status: response.status, detail });
    throw createWeatherError('SKY_SERVICE_UNAVAILABLE', 'The astronomy service returned an error.', {
      upstreamStatus: response.status,
    });
  }
}
