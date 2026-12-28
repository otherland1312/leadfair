import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { classifyError, fromMessage, requestOptions, toMessageParams, type MessagesClient } from "./messages-api.ts";
import { ResidencyError, type LLMProvider, type LLMRequest, type RegionTag } from "./types.ts";

/**
 * Direct Anthropic API. Region "global": NOT an EU route (ADR-009). Allowed for EU tenants only
 * with the explicit dev override (prototype rule).
 */
export class AnthropicDirectProvider implements LLMProvider {
  readonly route = "anthropic-direct";
  readonly region: RegionTag = "global";
  private client: Anthropic;
  constructor(client?: Anthropic) {
    this.client = client ?? new Anthropic();
  }
  supports(model: string) {
    return model.startsWith("claude-");
  }
  async call(req: LLMRequest) {
    const t0 = performance.now();
    const params = toMessageParams(req, req.model);
    try {
      const res: Anthropic.Message = req.refusalFallback
        ? // Server-side refusal fallback (beta, Sonnet/Opus 5.5 only). The beta types lag the API.
          ((await this.client.beta.messages.create(
            { ...(params as object), betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } as never,
            requestOptions(req),
          )) as unknown as Anthropic.Message)
        : await this.client.messages.create(params, requestOptions(req));
      return fromMessage(res, req, Math.round(performance.now() - t0));
    } catch (e) {
      throw classifyError(e);
    }
  }
}

/**
 * Bedrock model ids. Default: the Mantle form `anthropic.<model>`; EU residency comes from the
 * regional endpoint (bedrock-mantle.eu-*.api.aws). The `eu.` cross-region profile form is a
 * bedrock-runtime concept and unconfirmed on Mantle; it is supported as a config option
 * (BEDROCK_MODEL_FORM=eu-profile) until a first live call shows which form Mantle accepts.
 */
export const BEDROCK_MODEL_IDS: Readonly<Record<"mantle" | "eu-profile", Readonly<Record<string, string>>>> = {
  mantle: { "claude-haiku-5-5": "anthropic.claude-haiku-5-5", "claude-sonnet-5-5": "anthropic.claude-sonnet-5-5" },
  "eu-profile": {
    "claude-haiku-5-5": "eu.anthropic.claude-haiku-5-5",
    "claude-sonnet-5-5": "eu.anthropic.claude-sonnet-5-5",
  },
};

const EU_ENDPOINT = /^https:\/\/bedrock-mantle\.eu-[a-z]+-\d\.api\.aws(?:\/anthropic)?\/?$/;

export interface BedrockEuOptions {
  /** AWS region of the endpoint. Must be an EU region; default eu-central-1 (ADR-009). */
  awsRegion?: string;
  /** model id form (default "mantle"); ignored when modelIds is given */
  modelForm?: "mantle" | "eu-profile";
  /** canonical model -> Bedrock model id: `anthropic.*` or `eu.anthropic.*` only */
  modelIds?: Readonly<Record<string, string>>;
  /** Injected client (contract tests). Default: AnthropicBedrockMantle pinned to the EU endpoint. */
  client?: MessagesClient;
}

/**
 * ADR-009 primary EU route: Amazon Bedrock in an EU region through the Claude Messages API on the
 * Bedrock Mantle endpoint (`https://bedrock-mantle.<region>.api.aws/anthropic`, SigV4 service
 * `bedrock-mantle`).
 *
 * Guards (hard errors at construction): the region must be `eu-*`; the endpoint is computed from
 * that region and passed explicitly, and an ANTHROPIC_BEDROCK_MANTLE_BASE_URL override that does not
 * point at an EU Mantle endpoint is refused; model ids must be `anthropic.*` or
 * `eu.anthropic.*` (never `global.`/`us.`/`apac.`); no bearer token is taken from the environment
 * (apiKey: null, IAM credential chain only).
 *
 * Not run live: no AWS credentials exist in the build environment.
 */
export class BedrockEuProvider implements LLMProvider {
  readonly route: string;
  readonly region: RegionTag = "eu";
  readonly awsRegion: string;
  readonly endpoint: string;
  private modelIds: Readonly<Record<string, string>>;
  private clientOverride?: MessagesClient;
  private lazyClient?: MessagesClient;
  constructor(opts: BedrockEuOptions = {}) {
    this.awsRegion = opts.awsRegion ?? "eu-central-1";
    if (!/^eu-[a-z]+-\d$/.test(this.awsRegion))
      throw new ResidencyError(`Bedrock EU route: region ${this.awsRegion} is not an EU region`);
    this.endpoint = `https://bedrock-mantle.${this.awsRegion}.api.aws/anthropic`;
    this.route = `bedrock-${this.awsRegion}`;
    const override = process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL;
    if (override && (!EU_ENDPOINT.test(override) || !override.includes(`.${this.awsRegion}.`))) {
      throw new ResidencyError(
        "Bedrock EU route: ANTHROPIC_BEDROCK_MANTLE_BASE_URL points outside the configured EU Mantle endpoint; unset it",
      );
    }
    this.modelIds = opts.modelIds ?? BEDROCK_MODEL_IDS[opts.modelForm ?? "mantle"];
    for (const [m, id] of Object.entries(this.modelIds)) {
      if (!/^(?:eu\.)?anthropic\./.test(id))
        throw new ResidencyError(`Bedrock EU route: ${m} -> ${id} is not an anthropic.* or eu.anthropic.* model id`);
    }
    this.clientOverride = opts.client;
  }
  private get client(): MessagesClient {
    // Lazy: constructing the provider must not need AWS credentials (tests, routing, config checks).
    this.lazyClient ??=
      this.clientOverride ??
      new AnthropicBedrockMantle({ awsRegion: this.awsRegion, baseURL: this.endpoint, apiKey: null });
    return this.lazyClient;
  }
  /** test hook: the configured client (endpoint and auth assertions) */
  clientForTest(): MessagesClient {
    return this.client;
  }
  supports(model: string) {
    return model in this.modelIds;
  }
  modelId(model: string) {
    const id = this.modelIds[model];
    if (!id) throw new Error(`Bedrock EU route: no model id for ${model}`);
    return id;
  }
  async call(req: LLMRequest) {
    const t0 = performance.now();
    try {
      const res = await this.client.messages.create(toMessageParams(req, this.modelId(req.model)), requestOptions(req));
      return fromMessage(res, req, Math.round(performance.now() - t0));
    } catch (e) {
      throw classifyError(e);
    }
  }
}
