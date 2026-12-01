import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  DOGRAH_WIDGET_DISABLED,
  DograhPublic,
  dograhOffersCallback,
  DOGRAH_AGENT_NAME,
  DOGRAH_CHAT_BUTTON_TEXT,
  DOGRAH_CHAT_CONTAINER_ID,
  DOGRAH_WIDGET_BUTTON_TEXT,
  dograhSnippetHostMismatch,
  dograhWidgetSrc,
  dograhOffersWidget,
  BLANK_DIALERS,
  DEMO_DIALER_KINDS,
  DEMO_DIALER_LABELS,
  DograhDialers,
  type ApiEnv,
  type DemoCallsView,
  type DemoDialerConfig,
  type DemoDialerKind,
  type SaveDemoDialerInput,
  type ConnectDograhSiteOutput,
  type DograhConnectionView,
  type DograhWidgetDto,
  type DograhWorkflowRow,
  type SaveDograhConnectionInput,
  type TestDograhConnectionOutput,
} from '@superdemo/contracts';
import { Prisma } from '@superdemo/db';
import { ENV } from '../../config/config.module';
import { PrismaService } from '../../prisma/prisma.service';
import { decryptSecret, encryptSecret, fingerprint } from '../../shared/secret-box';
import { DograhClient } from './dograh.client';
import { CalendarService } from '../../calendar/calendar.service';
import { PlatformSettingsService } from '../../platform-settings/platform-settings.service';

/** Where a centre's Dograh credential came from. */
export type DograhSource = DograhConnectionView['source'];

/** A centre's host and key after fallbacks. `key` null means none was found. */
interface ResolvedDograh {
  baseUrl: string | null;
  key: string | null;
  source: DograhSource;
}

/** Heading the booking how-to is appended under; also what makes it idempotent. */
const BOOKING_MARKER = '## BOOKING APPOINTMENTS';

/** What a landing page is told before it starts a call. See warmVoiceModel. */
export interface VoiceWarmup {
  /** The model answered (or needs no waking). False still means "go ahead". */
  ready: boolean;
  /** How long this request waited on the model; 0 when it was already warm. */
  ms: number;
  /** The account's model is hosted, so there was nothing to wake. */
  skipped?: boolean;
}
/**
 * One wake-up attempt. Short on purpose: the page retries every couple of
 * seconds for up to three minutes, and a cold Modal server answers 503 at once
 * rather than holding the request, so a long wait only means one stuck request
 * holds every visitor's loader (they share it) without learning anything.
 */
const WARMUP_TIMEOUT_MS = 15_000;
/** Treated as warm this long after a good ping, well inside Modal's idle window. */
const WARM_FOR_MS = 60_000;
/** How long a centre's model endpoint is trusted before Dograh is asked again. */
const HEALTH_URL_TTL_MS = 10 * 60_000;

/** Nothing stored yet — the shape the editor and the page both start from. */
const EMPTY: DograhPublic = {
  workflowId: null,
  workflowName: '',
  workflowUuid: '',
  embedToken: '',
  chatEmbedToken: '',
  chatWorkflowId: null,
  chatEnabled: true,
  embedScript: '',
  allowedDomains: [],
  callMode: 'both',
};

/**
 * Which Dograh a given centre's landing page talks to.
 *
 * Resolution mirrors CrmResolver deliberately: a centre's own row wins; a
 * centre that has saved no key inherits the platform-wide Dograh (saved from
 * the platform page, PlatformSettingsService) and only then the deployment's
 * DOGRAH_BASE_URL and DOGRAH_API_KEY. That is what lets one key light up every
 * seeded tenant for a demo, while a real client's key stays scoped to their row.
 */
@Injectable()
export class DograhService {
  private readonly log = new Logger(DograhService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: ApiEnv,
    private readonly calendar: CalendarService,
    private readonly platform: PlatformSettingsService,
  ) {}

  private parsePublic(raw: Prisma.JsonValue | null): DograhPublic {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY };
    const parsed = DograhPublic.safeParse(raw);
    if (!parsed.success) {
      // A row written by a newer version, or by hand. Falling back to empty is
      // better than throwing: an unreadable config must not 500 the website
      // editor, which is the one place someone can fix it.
      this.log.warn('Setting.dograhPublic did not parse; treating as unconnected');
      return { ...EMPTY };
    }
    return parsed.data;
  }

  private async row(orgId: string) {
    return this.prisma.setting.findFirst({
      where: { orgId },
      select: {
        dograhBaseUrl: true,
        dograhPublic: true,
        dograhSecretsEnc: true,
        dograhDialers: true,
        dograhUpdatedAt: true,
        // For dialersView's build notice: the agent build reports on the
        // enrichment's status fields.
        enrichStatus: true,
        enrichError: true,
      },
    });
  }

  /**
   * This centre's host and key, after fallbacks.
   *
   * - The centre's own key: used with the centre's host, else the platform's,
   *   else the deployment's.
   * - No key of its own: the platform pair when the platform has both a host
   *   and a key. The pair is taken whole — a platform key is only trusted
   *   against the platform host, so a stale host saved on the centre cannot
   *   pair with it. Otherwise the deployment's key, with the centre's host,
   *   else the deployment's (exactly as before the platform setting existed).
   * - Nothing anywhere: `source: 'none'` and the best host known, so the
   *   editor can still show one.
   *
   * Throws only for a stored centre key that cannot be read; `safe` turns that
   * into "no key" for read-only views, which must load so it can be replaced.
   */
  private async resolve(
    row: { dograhBaseUrl?: string | null; dograhSecretsEnc?: string | null } | null | undefined,
    opts: { safe?: boolean } = {},
  ): Promise<ResolvedDograh> {
    const own = row?.dograhBaseUrl?.trim() || null;
    const envBase = this.env.DOGRAH_BASE_URL?.trim() || null;
    const envKey = this.env.DOGRAH_API_KEY?.trim() || null;
    const platform = await this.platform.dograh();
    const platBase = platform.baseUrl?.trim() || null;
    const platKey = platform.apiKey?.trim() || null;

    if (row?.dograhSecretsEnc) {
      const baseUrl = own ?? platBase ?? envBase;
      try {
        if (!this.env.CRM_SECRET_KEY) {
          throw new BadRequestException(
            'CRM_SECRET_KEY is not configured, so this centre’s stored Dograh key cannot be read',
          );
        }
        return {
          baseUrl,
          key: decryptSecret(row.dograhSecretsEnc, this.env.CRM_SECRET_KEY),
          source: 'centre',
        };
      } catch (e) {
        if (opts.safe) return { baseUrl, key: null, source: 'none' };
        throw e;
      }
    }
    if (platBase && platKey) return { baseUrl: platBase, key: platKey, source: 'platform' };
    if (envKey) return { baseUrl: own ?? envBase ?? platBase, key: envKey, source: 'deployment' };
    return { baseUrl: own ?? platBase ?? envBase, key: null, source: 'none' };
  }

  /** A client for this centre, or a clear reason there is none. */
  private async clientFor(orgId: string): Promise<{ client: DograhClient; pub: DograhPublic }> {
    const row = await this.row(orgId);
    const resolved = await this.resolve(row);
    if (!resolved.baseUrl) {
      throw new BadRequestException('No Dograh host is configured for this centre');
    }
    if (!resolved.key) {
      throw new BadRequestException(
        'No Dograh API key for this centre — add one, connect the platform Dograh, or set DOGRAH_API_KEY for the deployment',
      );
    }
    return {
      client: new DograhClient(resolved.baseUrl, resolved.key),
      pub: this.parsePublic(row?.dograhPublic ?? null),
    };
  }

  /** whoAmI plus a workflow count, phrased for a person. Throws on failure. */
  private async probe(client: DograhClient): Promise<{ detail: string; workflowCount: number | null }> {
    const me = await client.whoAmI();
    const count = await client.workflowCount().catch(() => null);
    return {
      workflowCount: count?.total ?? null,
      detail: me.email
        ? `Connected as ${me.email}${count ? ` — ${count.total} workflow(s)` : ''}`
        : `Connected${count ? ` — ${count.total} workflow(s)` : ''}`,
    };
  }

  /**
   * Prove a host and key work, without storing either.
   *
   * For the platform page's "Test" button: the same check `test(orgId)` runs,
   * against credentials that belong to no centre.
   */
  async testConnection(baseUrl: string, apiKey: string): Promise<{ ok: boolean; detail: string }> {
    const host = baseUrl?.trim();
    const key = apiKey?.trim();
    if (!host) return { ok: false, detail: 'No Dograh host given' };
    if (!key) return { ok: false, detail: 'No Dograh API key given' };
    try {
      const { detail } = await this.probe(new DograhClient(host, key));
      return { ok: true, detail };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : 'Could not reach Dograh' };
    }
  }

  /** What the website editor renders. Never carries the key. */
  async view(orgId: string): Promise<DograhConnectionView> {
    const row = await this.row(orgId);
    const pub = this.parsePublic(row?.dograhPublic ?? null);
    // Safe: an undecryptable centre key shows as "no key" so it can be replaced.
    const resolved = await this.resolve(row, { safe: true });
    const { baseUrl } = resolved;
    return {
      connected: Boolean(baseUrl && resolved.key && pub.workflowId && pub.embedToken),
      baseUrl,
      hasApiKey: Boolean(resolved.key),
      // Predates the platform setting, so it is true for either inherited source.
      inheritedFromDeployment: resolved.source === 'platform' || resolved.source === 'deployment',
      source: resolved.source,
      workflowId: pub.workflowId,
      workflowName: pub.workflowName || null,
      hasEmbedToken: Boolean(pub.embedToken),
      canDemoCall: Boolean(pub.workflowUuid),
      hasChatToken: Boolean(pub.chatEmbedToken),
      chatEnabled: pub.chatEnabled,
      allowedDomains: pub.allowedDomains,
      callMode: pub.callMode,
      snippetHostWarning: baseUrl
        ? dograhSnippetHostMismatch(pub.embedScript, baseUrl)
        : null,
      updatedAt: row?.dograhUpdatedAt ?? null,
    };
  }

  /**
   * Save the host, optionally a new key, and which workflow the page uses.
   *
   * Changing the workflow clears the embed token: a token is minted against one
   * workflow id, so keeping the old one would leave the page quietly talking to
   * the previous agent. The editor re-mints as its next step.
   */
  async save(orgId: string, input: SaveDograhConnectionInput): Promise<DograhConnectionView> {
    const row = await this.row(orgId);
    const pub = this.parsePublic(row?.dograhPublic ?? null);

    let enc = row?.dograhSecretsEnc ?? null;
    if (input.apiKey) {
      if (!this.env.CRM_SECRET_KEY) {
        throw new BadRequestException(
          'CRM_SECRET_KEY must be set before a Dograh key can be stored — it encrypts it at rest',
        );
      }
      enc = encryptSecret(input.apiKey, this.env.CRM_SECRET_KEY);
      this.log.log(`dograh: key stored for org=${orgId} fp=${fingerprint(input.apiKey)}`);
    }

    const nextWorkflowId = input.workflowId === undefined ? pub.workflowId : input.workflowId;
    const workflowChanged = nextWorkflowId !== pub.workflowId;

    const next: DograhPublic = {
      ...pub,
      workflowId: nextWorkflowId,
      workflowName: workflowChanged ? '' : pub.workflowName,
      workflowUuid: workflowChanged ? '' : pub.workflowUuid,
      embedToken: workflowChanged ? '' : pub.embedToken,
      chatEmbedToken: workflowChanged ? '' : pub.chatEmbedToken,
      // A new workflow needs a new twin; the old one no longer matches it.
      chatWorkflowId: workflowChanged ? null : pub.chatWorkflowId,
      chatEnabled: input.chatEnabled ?? pub.chatEnabled,
      embedScript: workflowChanged ? '' : pub.embedScript,
      allowedDomains: workflowChanged ? [] : pub.allowedDomains,
      callMode: input.callMode ?? pub.callMode,
    };

    await this.prisma.setting.update({
      where: { orgId },
      data: {
        dograhBaseUrl: input.baseUrl,
        dograhPublic: next as unknown as Prisma.InputJsonValue,
        dograhSecretsEnc: enc,
        dograhUpdatedAt: new Date(),
      },
    });
    return this.view(orgId);
  }

  /** Prove the stored credential works, and say how much it can see. */
  async test(orgId: string): Promise<TestDograhConnectionOutput> {
    const row = await this.row(orgId);
    const baseUrl = (await this.resolve(row, { safe: true })).baseUrl ?? '';
    try {
      const { client } = await this.clientFor(orgId);
      const { detail, workflowCount } = await this.probe(client);
      return { ok: true, baseUrl, workflowCount, detail };
    } catch (e) {
      return {
        ok: false,
        baseUrl,
        workflowCount: null,
        detail: e instanceof Error ? e.message : 'Could not reach Dograh',
      };
    }
  }

  /**
   * 502 rather than 500 when Dograh says no.
   *
   * Nothing here is broken: we are a gateway to the client's own host and it
   * refused. A bare "Internal server error" would send whoever is configuring
   * this looking for a crash in our code instead of at the key they just
   * pasted, which is the exact failure DriverErrorFilter was written to stop.
   */
  async workflows(orgId: string): Promise<DograhWorkflowRow[]> {
    const { client } = await this.clientFor(orgId);
    try {
      return await client.listWorkflows();
    } catch (e) {
      throw new BadGatewayException(
        e instanceof Error ? e.message : 'Dograh did not return a workflow list',
      );
    }
  }

  /**
   * Mint the page's embed token, locked to the domains the page is served from.
   *
   * The domain list is derived here rather than typed by an admin: it is the
   * only thing standing between a public token and someone else's page, and a
   * field someone can leave blank is a field someone will leave blank.
   */
  async connectSite(orgId: string, workflowName?: string): Promise<ConnectDograhSiteOutput> {
    const { client, pub } = await this.clientFor(orgId);
    if (!pub.workflowId) {
      throw new BadRequestException('Choose a Dograh workflow before connecting the page');
    }

    const domains = this.allowedDomains();
    try {
      // Same branding and the same voice+chat pair as the generated path — a
      // hand-picked agent should not be a lesser citizen than a generated one.
      const pair = await this.mintPair(client, pub.workflowId, domains, pub.chatWorkflowId);

      /**
       * Store the workflow's name alongside the token.
       *
       * So the editor can say *which* agent is connected without a second
       * authenticated round-trip to Dograh — which matters precisely when that
       * round-trip is what is failing. A name we cannot look up is left as it
       * was rather than blanked; it is a label, and losing it must not fail a
       * mint that otherwise succeeded.
       */
      const named =
        workflowName ??
        (await client
          .listWorkflows()
          .then((ws) => ws.find((w) => w.id === pub.workflowId)?.name)
          .catch(() => undefined)) ??
        pub.workflowName;

      /*
       * Fill in the uuid while we are here.
       *
       * A workflow picked by hand in the editor only ever had its numeric id
       * stored, and the public call route keys on the uuid — so without this a
       * manually-connected agent could serve the landing page but never take a
       * demo call, which reads as the demo-call feature being broken rather
       * than as a missing lookup.
       */
      const uuid =
        pub.workflowUuid ||
        (await client.workflowUuid(pub.workflowId).catch(() => null)) ||
        '';

      await this.prisma.setting.update({
        where: { orgId },
        data: {
          dograhPublic: {
            ...pub,
            workflowName: named,
            embedToken: pair.voice.token,
            chatEmbedToken: pair.chat?.token ?? '',
            chatWorkflowId: pair.chat?.workflowId ?? null,
            workflowUuid: uuid,
            embedScript: pair.voice.script,
            allowedDomains: domains,
          } as unknown as Prisma.InputJsonValue,
          dograhUpdatedAt: new Date(),
        },
      });
      return {
        ok: true,
        detail: pair.chat
          ? `The page can now open a voice call or a chat with workflow ${pub.workflowId}`
          : `The page can now open a voice call with workflow ${pub.workflowId} — chat was refused`,
        hasEmbedToken: true,
        allowedDomains: domains,
      };
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'Could not mint an embed token',
        hasEmbedToken: Boolean(pub.embedToken),
        allowedDomains: pub.allowedDomains,
      };
    }
  }

  /**
   * The hosts a landing page is actually served from.
   *
   * WEB_ORIGIN is where the pages live. Localhost is included only when
   * WEB_ORIGIN itself is local, so a production token is never valid on a
   * developer's machine.
   */
  private allowedDomains(): string[] {
    const out = new Set<string>();
    try {
      const host = new URL(this.env.WEB_ORIGIN).hostname;
      out.add(host);
      if (host === 'localhost' || host === '127.0.0.1') {
        out.add('localhost');
        out.add('127.0.0.1');
      }
    } catch {
      /* WEB_ORIGIN is url-validated by the env schema, so this cannot happen. */
    }
    return [...out];
  }

  /** Per centre: its voice model endpoint, and when we looked. */
  private readonly modelEndpoints = new Map<
    string,
    { endpoint: { baseUrl: string; model: string; apiKey: string | null } | null; at: number }
  >();
  /** Per model server: when it last answered, and the request in flight if any. */
  private readonly warmth = new Map<string, { okAt: number; inflight: Promise<VoiceWarmup> | null }>();

  /**
   * Wake the centre's voice model before a visitor's call needs it.
   *
   * The self-hosted Gemma behind most agents runs on Modal, which scales to
   * zero when idle. The first call after a quiet spell then either waits on a
   * cold container or — after 2 s of silence — is handed to the fallback model
   * mid-turn, and to the visitor both just sound like a slow agent.
   *
   * The wake-up is a real one-token completion, not a health check: it starts
   * the container, loads the model and runs it once, so the caller's first turn
   * is the model's second. Answered means warm.
   *
   * `fresh` skips the "answered in the last minute" shortcut — the press of
   * "Talk to Stella" always sends one, so the loader reflects the model as it is
   * now. Concurrent requests still share one completion.
   *
   * Never throws: a page must be able to start the call whatever happens here,
   * so every failure is `ready: false` and the caller proceeds anyway.
   */
  async warmVoiceModel(orgId: string, opts: { fresh?: boolean } = {}): Promise<VoiceWarmup> {
    const started = Date.now();
    let endpoint: { baseUrl: string; model: string; apiKey: string | null } | null;
    try {
      const cached = this.modelEndpoints.get(orgId);
      if (cached && Date.now() - cached.at < HEALTH_URL_TTL_MS) {
        endpoint = cached.endpoint;
      } else {
        // The page's own agent: it may run on a different server than the
        // account default (see pinAgentLlm), and that server is the one to wake.
        const { client, pub } = await this.clientFor(orgId);
        endpoint = await client.voiceModelEndpoint(pub.workflowId);
        this.modelEndpoints.set(orgId, { endpoint, at: Date.now() });
      }
    } catch (e) {
      this.log.warn(`warm-up: no model address for org=${orgId} — ${e instanceof Error ? e.message : e}`);
      return { ready: false, ms: Date.now() - started };
    }
    // A hosted model (no base_url) does not sleep: nothing to wait for.
    if (!endpoint) return { ready: true, ms: 0, skipped: true };

    const key = `${endpoint.baseUrl}|${endpoint.model}`;
    const entry = this.warmth.get(key) ?? { okAt: 0, inflight: null };
    this.warmth.set(key, entry);
    if (!opts.fresh && Date.now() - entry.okAt < WARM_FOR_MS) return { ready: true, ms: 0 };

    // A key we can use: the model server's own (Dograh masks it), else ours.
    const apiKey = endpoint.apiKey ?? this.env.VOICE_MODEL_API_KEY?.trim() ?? null;

    // Every visitor arriving during a cold start shares one request.
    entry.inflight ??= (async (): Promise<VoiceWarmup> => {
      const t0 = Date.now();
      // With a key: a one-token completion, which runs the model. Without one:
      // the server's root `/health`, which wakes the container and only answers
      // once the model is loaded, but does not run it.
      const how = apiKey ? 'completion' : 'health';
      try {
        const res = apiKey
          ? await fetch(`${endpoint.baseUrl}/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
              body: JSON.stringify({
                model: endpoint.model,
                messages: [{ role: 'user', content: 'Say OK.' }],
                max_tokens: 1,
                temperature: 0,
              }),
              signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
            })
          : await fetch(new URL('/health', endpoint.baseUrl), { signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS) });
        if (res.ok) {
          entry.okAt = Date.now();
          const ms = Date.now() - t0;
          this.log.log(`warm-up: ${endpoint.model} ${how} answered in ${ms} ms`);
          return { ready: true, ms };
        }
        this.log.warn(`warm-up: ${endpoint.model} ${how} answered ${res.status}`);
      } catch (e) {
        this.log.warn(`warm-up: ${endpoint.model} did not answer — ${e instanceof Error ? e.message : e}`);
      }
      // Ask Dograh again on the next attempt: the agent may have moved to
      // another model server, and a cached address would keep waking the old
      // one for the rest of the cache window while the page sits at 99%.
      this.modelEndpoints.delete(orgId);
      return { ready: false, ms: Date.now() - t0 };
    })().finally(() => {
      entry.inflight = null;
    });
    return entry.inflight;
  }

  /** What a public page is handed. Safe by construction: no key, ever. */
  async widgetFor(orgId: string): Promise<DograhWidgetDto> {
    const row = await this.row(orgId);
    const pub = this.parsePublic(row?.dograhPublic ?? null);
    // Resolved exactly as clientFor does, so it is the host the token was minted on.
    const { baseUrl } = await this.resolve(row, { safe: true });
    const usable = Boolean(baseUrl && pub.embedToken && pub.workflowId);
    if (!usable || !baseUrl) return DOGRAH_WIDGET_DISABLED;
    const dialers = this.parseDialers(row?.dograhDialers ?? null);

    const scriptSrc = dograhWidgetSrc(baseUrl, pub.embedToken);
    const chatScriptSrc =
      pub.chatEnabled && pub.chatEmbedToken
        ? dograhWidgetSrc(baseUrl, pub.chatEmbedToken)
        : null;
    return {
      enabled: dograhOffersWidget(pub.callMode) && Boolean(scriptSrc),
      baseUrl,
      embedToken: pub.embedToken,
      scriptSrc,
      chatScriptSrc: dograhOffersWidget(pub.callMode) ? chatScriptSrc : null,
      chatContainerId: DOGRAH_CHAT_CONTAINER_ID,
      callbackViaDograh: dograhOffersCallback(pub.callMode),
      callTypes: this.siteCallTypes(pub, dialers),
    };
  }

  /**
   * The demo calls a landing page's call panel can offer.
   *
   * Talking in the page is the landing page's own (inbound) agent, so it
   * follows the page's call mode and an inbound slot that is switched on.
   * The two that ring the visitor need the page's mode to allow ringing and
   * their slot to have an agent — except a callback, which falls back to the
   * page's agent exactly as the callback form always has.
   */
  private siteCallTypes(
    pub: DograhPublic,
    dialers: DograhDialers,
  ): DograhWidgetDto['callTypes'] {
    const out: DograhWidgetDto['callTypes'] = [];
    const ready = (k: DemoDialerKind) => dialers[k].enabled && Boolean(dialers[k].workflowId);
    if (dograhOffersWidget(pub.callMode) && dialers.inbound.enabled) out.push('inbound');
    if (dograhOffersCallback(pub.callMode)) {
      if (dialers.outbound.enabled) out.push('outbound');
      if (ready('info')) out.push('info');
    }
    return out;
  }

  /**
   * Mint the page's two tokens: a floating voice bubble and an inline chat panel.
   *
   * Both point at the same workflow. They have to be separate tokens because
   * the widget resolves its mode from `settings.widgetType` when it loads, so
   * one token can be voice or chat but never both — and the settings keys are
   * camelCase, which their API will accept in any case and then silently
   * ignore (see createEmbedToken).
   *
   * Chat is inline rather than a second bubble: the bundle only knows one
   * position, so two floating widgets would sit on top of each other.
   */
  private async mintPair(
    client: DograhClient,
    workflowId: number,
    domains: string[],
    existingChatWorkflowId: number | null,
  ): Promise<{
    voice: { token: string; script: string };
    chat: { token: string; workflowId: number } | null;
  }> {
    const voice = await client.createEmbedToken(workflowId, domains, {
      widgetType: 'voice',
      buttonText: DOGRAH_WIDGET_BUTTON_TEXT,
      callToActionText: 'Click to speak to us now',
    });
    if (!voice.token) throw new Error('Dograh returned no token');

    /*
     * Chat failing does not fail the connect.
     *
     * The voice button is what the page is for; chat is the extra. A Dograh
     * that gave us one and refused the other should leave a working page rather
     * than no page — so this branch swallows and logs.
     */
    const chat = await (async () => {
      // Reuse the twin if we already made one. Duplicating per re-issue would
      // leave a workflow behind on the client's Dograh for every button click.
      const twinId =
        existingChatWorkflowId ?? (await client.duplicateWorkflow(workflowId)).id;
      /*
       * The twin is published too.
       *
       * A duplicate carries the graph but arrives as its own draft, so without
       * this the chat widget served Dograh's generated agent — introducing
       * itself as Sam — while voice served ours. Two widgets, one prompt, and
       * only one of them right is worse than neither.
       */
      const twinPub = await client.publishWorkflow(twinId);
      if (!twinPub.published) {
        this.log.warn(`dograh: chat twin ${twinId} not published (${twinPub.detail})`);
      }
      const minted = await client.createEmbedToken(twinId, domains, {
        widgetType: 'chat',
        buttonText: DOGRAH_CHAT_BUTTON_TEXT,
        callToActionText: 'Click to start chatting',
        embedMode: 'inline',
        containerId: DOGRAH_CHAT_CONTAINER_ID,
      });
      if (!minted.token) throw new Error('Dograh returned no chat token');
      return { token: minted.token, workflowId: twinId };
    })().catch((e: unknown) => {
      this.log.warn(
        `dograh: chat not provisioned for workflow ${workflowId} — ${e instanceof Error ? e.message : e}`,
      );
      return null;
    });

    return {
      voice: { token: voice.token, script: voice.embed_script ?? '' },
      chat,
    };
  }

  /**
   * Generate a voice agent for this centre and wire the landing page to it.
   *
   * Called by enrichment, from a website the operator pasted. Three steps that
   * have to happen in order, and each one is reported separately because they
   * fail for different reasons: Dograh builds the workflow (a model building a
   * call graph — slow, and the step most likely to time out), we look up its
   * uuid (needed for the demo call and absent from the create response), then
   * mint the page's embed token.
   *
   * The button says "Talk to Stella" rather than Dograh's default "Start Voice
   * Call", because on a client's own landing page the agent is theirs, not a
   * product feature they are being shown.
   */
  async buildAgentFor(
    orgId: string,
    brief: {
      useCase: string;
      activityDescription: string;
      greeting?: string;
      /** The scraped site, put in Dograh's KB so the agent can answer specifics. */
      /** Facts from the site, written into the agent's prompt. */
      facts?: string;
      /** What the agent calls itself. Never Dograh's hardcoded "Sam". */
      agentName?: string;
      businessName?: string;
      /** One routed stage per thing callers ring about. */
      stages?: { name: string; purpose: string; routeWhen: string }[];
    },
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    let client: DograhClient;
    let pub: DograhPublic;
    try {
      ({ client, pub } = await this.clientFor(orgId));
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : 'no Dograh configured' };
    }

    try {
      const created = await client.createWorkflowFromTemplate({
        callType: 'inbound',
        useCase: brief.useCase || 'inbound enquiry handling',
        activityDescription: brief.activityDescription,
      });
      // First, so the stage rebuild and the chat twin both inherit it.
      await this.pinAgentLlm(client, created.id);

      /*
       * Replace the generated skeleton with a routed, multi-stage graph.
       *
       * `create/template` is used for what it is good at — reading a website
       * and working out what the business does — and then its four-node output
       * is rebuilt into one stage per caller intent, cross-linked so somebody
       * can change subject mid-call. See buildStageGraph for why this is
       * constructed rather than asked for.
       *
       * The facts go on the global node, which every stage inherits, so one
       * write reaches the greeting, every stage and the close.
       *
       * Best-effort: a failure here leaves the four-node agent Dograh
       * generated, which still works. Better a plainer agent than none.
       */
      if (brief.stages?.length && brief.facts) {
        try {
          const built = await client.buildStageGraph(created.id, {
            businessName: brief.businessName ?? 'this business',
            agentName: brief.agentName ?? DOGRAH_AGENT_NAME,
            overallGoal:
              brief.useCase ||
              'Answer whatever the caller needs from the facts you have been given.',
            facts: brief.facts,
            greeting:
              brief.greeting ||
              `Thank you for calling ${brief.businessName ?? 'us'}, this is ${
                brief.agentName ?? DOGRAH_AGENT_NAME
              } — how can I help you today?`,
            stages: brief.stages,
          });
          this.log.log(
            `dograh: workflow ${created.id} rebuilt as ${built.nodes} nodes / ${built.edges} edges ` +
              `(${brief.stages.length} stages, valid=${built.valid})`,
          );
        } catch (e) {
          this.log.warn(
            `dograh: workflow ${created.id} kept its generated graph — ` +
              `${e instanceof Error ? e.message : e}`,
          );
        }
      } else if (brief.facts) {
        // No stages to build from: at least get the facts and the name in.
        try {
          const definition = created.workflow_definition;
          if (definition && typeof definition === 'object') {
            const r = await client.injectFacts(created.id, definition, {
              businessName: brief.businessName ?? 'this business',
              agentName: brief.agentName ?? DOGRAH_AGENT_NAME,
              facts: brief.facts,
            });
            this.log.log(
              `dograh: facts written into ${r.nodesTouched} node(s) of workflow ${created.id}`,
            );
          }
        } catch (e) {
          this.log.warn(
            `dograh: workflow ${created.id} built but facts not written — ` +
              `${e instanceof Error ? e.message : e}`,
          );
        }
      }

      const uuid = await client.workflowUuid(created.id).catch(() => null);

      // Duplicated *after* the documents are attached, so the chat twin
      // inherits them rather than being a copy of the un-sourced agent.
      const domains = this.allowedDomains();
      const pair = await this.mintPair(client, created.id, domains, null);

      const next: DograhPublic = {
        ...pub,
        workflowId: created.id,
        workflowName: created.name,
        workflowUuid: uuid ?? '',
        embedToken: pair.voice.token,
        embedScript: pair.voice.script,
        chatEmbedToken: pair.chat?.token ?? '',
        chatWorkflowId: pair.chat?.workflowId ?? null,
        allowedDomains: domains,
      };
      await this.prisma.setting.update({
        where: { orgId },
        data: {
          dograhPublic: next as unknown as Prisma.InputJsonValue,
          dograhUpdatedAt: new Date(),
        },
      });
      await this.registerForImport(orgId, client, [created.id, pair.chat?.workflowId ?? null]);
      this.log.log(
        `dograh: built workflow ${created.id} ("${created.name}") for org=${orgId}` +
          (uuid ? '' : ' — no uuid returned, so demo calls are unavailable'),
      );
      return { ok: true };
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'Dograh could not build the agent',
      };
    }
  }

  /**
   * Build the outbound and info agents, and point all three demo slots.
   *
   * Runs after buildAgentFor, whose workflow becomes the inbound slot — it is
   * already the agent that answers the published number and the landing page,
   * so a second inbound agent would only be a copy that can drift from it.
   *
   * The two new ones are built from the same scrape with `callType: 'outbound'`,
   * because both of them speak first: one rings a lead back, the other delivers
   * something and hangs up. They get the facts block but not the routed stage
   * graph — that graph is a switchboard for a caller who rang with a question,
   * and neither of these calls starts with one.
   *
   * Only the kinds the operator ticked are built or switched on; the rest are
   * left exactly as they were.
   *
   * Built in parallel, since each is a model generating a call flow and two in
   * a row would double the wait. Each one fails on its own: a slot whose agent
   * could not be built is left as it was and named in the result, rather than
   * costing the other its agent.
   */
  async buildDemoAgentsFor(
    orgId: string,
    kinds: readonly DemoDialerKind[],
    brief: { businessName: string; scraped: string; facts: string; agentName?: string },
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    let client: DograhClient;
    let pub: DograhPublic;
    try {
      ({ client, pub } = await this.clientFor(orgId));
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : 'no Dograh configured' };
    }
    const agentName = brief.agentName ?? DOGRAH_AGENT_NAME;
    const name = brief.businessName;

    const specs: Record<'outbound' | 'info', { useCase: string; job: string }> = {
      outbound: {
        useCase: `${name} — outbound callback`.slice(0, 80),
        job:
          'Build an outbound phone agent that calls back a person who left their number on this ' +
          "business's website or enquired earlier. It introduces itself and the business, says why " +
          'it is calling, finds out what the person needs, answers from the facts, qualifies their ' +
          'interest and agrees a next step with a human colleague.',
      },
      info: {
        useCase: `${name} — information call`.slice(0, 80),
        job:
          'Build an outbound information call for this business: a short, one-way call that ' +
          'delivers a reminder, a confirmation or a status update about the business, checks the ' +
          'person heard it, answers at most a brief question from the facts, and ends politely. ' +
          'It does not sell, qualify or book anything.',
      },
    };

    const build = async (kind: 'outbound' | 'info'): Promise<DemoDialerConfig> => {
      const created = await client.createWorkflowFromTemplate({
        callType: 'outbound',
        useCase: specs[kind].useCase,
        activityDescription:
          `${specs[kind].job} Everything below is the text of their own website.\n\n` +
          brief.scraped.slice(0, 12_000),
      });
      await this.pinAgentLlm(client, created.id);
      const definition = created.workflow_definition;
      if (definition && typeof definition === 'object') {
        // Best-effort, as in buildAgentFor: an agent without the facts block
        // still places the call.
        await client
          .injectFacts(created.id, definition, { businessName: name, agentName, facts: brief.facts })
          .catch((e: unknown) =>
            this.log.warn(
              `dograh: ${kind} workflow ${created.id} built but facts not written — ` +
                `${e instanceof Error ? e.message : e}`,
            ),
          );
      }
      const uuid = await client.workflowUuid(created.id).catch(() => null);
      if (!uuid) throw new Error(`Dograh returned no uuid for the ${kind} agent, so it cannot be dialled`);
      return {
        enabled: true,
        workflowId: created.id,
        workflowUuid: uuid,
        workflowName: created.name,
        embedToken: '',
      };
    };

    /*
     * Only what is missing.
     *
     * Enrichment is retried by the outbox, and a centre can be queued by its
     * creation, a Voice-panel save and the backfill in turn. Building
     * unconditionally left a fresh pair of agents in Dograh on every attempt.
     * A slot that already has a dialable agent is kept; re-reading a site on
     * purpose clears the slots first (EnrichmentService.restart), so that path
     * still rebuilds.
     */
    const before = this.parseDialers((await this.row(orgId))?.dograhDialers ?? null);
    const wants = (kind: 'outbound' | 'info') => kinds.includes(kind) && !before[kind]?.workflowUuid;

    const [outbound, info] = await Promise.allSettled([
      wants('outbound') ? build('outbound') : null,
      wants('info') ? build('info') : null,
    ]);

    // Re-read rather than reuse: an operator may have touched a slot while the
    // two agents were being generated, and their change should survive this.
    const row = await this.row(orgId);
    const dialers = this.parseDialers(row?.dograhDialers ?? null);
    const failed: string[] = [];

    // Pages connected before the uuid was stored have only the id; look it up.
    const pageUuid =
      pub.workflowUuid || (pub.workflowId ? await client.workflowUuid(pub.workflowId).catch(() => '') : '');
    if (!kinds.includes('inbound')) {
      // Not chosen: the landing page still has its agent, the slot stays as is.
    } else if (pub.workflowId && pageUuid) {
      dialers.inbound = {
        enabled: true,
        workflowId: pub.workflowId,
        workflowUuid: pageUuid,
        workflowName: pub.workflowName,
        // Shared with the landing page — see webCallScript on why a token is
        // never minted twice for one workflow.
        embedToken: pub.embedToken,
      };
    } else {
      failed.push('inbound (the landing-page agent has no uuid)');
    }
    for (const [kind, r] of [['outbound', outbound], ['info', info]] as const) {
      if (r.status === 'fulfilled') {
        if (r.value) dialers[kind] = r.value;
      } else {
        const why = r.reason instanceof Error ? r.reason.message : String(r.reason);
        failed.push(`${kind} (${why})`);
        this.log.warn(`dograh: ${kind} demo agent not built for org=${orgId} — ${why}`);
      }
    }

    await this.prisma.setting.update({
      where: { orgId },
      data: { dograhDialers: dialers as unknown as Prisma.InputJsonValue },
    });
    await this.registerForImport(orgId, client, [
      pub.workflowId,
      pub.chatWorkflowId,
      ...DEMO_DIALER_KINDS.map((k) => dialers[k].workflowId),
    ]);
    this.log.log(
      `dograh: demo slots for org=${orgId} — inbound=${dialers.inbound.workflowId} ` +
        `outbound=${dialers.outbound.workflowId} info=${dialers.info.workflowId}`,
    );
    return failed.length ? { ok: false, detail: `not set up: ${failed.join('; ')}` } : { ok: true };
  }

  /**
   * Make this centre's agents' calls show up in its Inbox.
   *
   * DograhSyncService imports finished runs for centres with a `dograhOrgId`,
   * keeping only the workflows in `dograhWorkflowIds`. Nothing set either for
   * agents built here, so their calls never arrived. Both are now set
   * whenever this centre gets an agent:
   *
   * - the Dograh organisation is the one the key belongs to, and is only
   *   filled when empty — an operator who mapped a centre to a different
   *   Dograh org by hand keeps that mapping;
   * - workflow ids are only ever added. That list must never be left empty
   *   for a centre on the shared deployment key: empty means "every workflow
   *   in the organisation", which is every other centre's calls too.
   *
   * Best-effort: a failure here costs the Inbox entries, not the agent.
   */
  /**
   * Pin a workflow SuperDemo just created to the configured agent LLM
   * (DOGRAH_AGENT_LLM_CONNECTION + DOGRAH_AGENT_LLM_MODEL), so every new agent
   * runs on the quantised Gemma whatever the Dograh organisation default is.
   *
   * Unset connection: nothing happens and the workflow runs on the default.
   * Best-effort: an agent on the default model still answers calls, so a
   * failure is logged and the build carries on.
   */
  private async pinAgentLlm(client: DograhClient, workflowId: number): Promise<void> {
    const connectionUuid = this.env.DOGRAH_AGENT_LLM_CONNECTION;
    if (!connectionUuid) return;
    const model = this.env.DOGRAH_AGENT_LLM_MODEL;
    try {
      const r = await client.pinWorkflowLlm(workflowId, { connectionUuid, model });
      this.log.log(
        `dograh: workflow ${workflowId} pinned to ${model} (published=${r.published}${r.detail ? `, ${r.detail}` : ''})`,
      );
    } catch (e) {
      this.log.warn(
        `dograh: workflow ${workflowId} left on the default model — ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  private async registerForImport(orgId: string, client: DograhClient, ids: (number | null)[]): Promise<void> {
    const add = ids.filter((id): id is number => typeof id === 'number');
    if (add.length === 0) return;
    try {
      const org = await this.prisma.organization.findUnique({
        where: { id: orgId },
        select: { dograhOrgId: true, dograhWorkflowIds: true },
      });
      if (!org) return;
      // Only asked when unknown, so a voice host that is slow to answer cannot
      // cost a centre the calls of an agent it has just been given.
      const me = org.dograhOrgId
        ? null
        : ((await client.whoAmI()) as { organization_id?: number });
      const dograhOrgId =
        org.dograhOrgId ?? (typeof me?.organization_id === 'number' ? me.organization_id : null);
      await this.prisma.organization.update({
        where: { id: orgId },
        data: {
          dograhOrgId,
          dograhWorkflowIds: [...new Set([...org.dograhWorkflowIds, ...add])],
        },
      });
    } catch (e) {
      this.log.warn(
        `dograh: calls of workflows ${add.join(', ')} will not reach org=${orgId}'s Inbox — ` +
          `${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /**
   * Let this centre's agents book appointments in its calendar, mid-call.
   *
   * Two Dograh HTTP tools — check availability, book — whose URLs carry the
   * centre's calendar token, attached to every agent that talks to a customer:
   * the landing page's (and its chat twin), and the inbound and outbound demo
   * slots. Not the info slot: that call is one-way by design, with nothing
   * to book.
   *
   * Both endpoints answer in sentences the agent can read out, including when
   * a time is taken — so the prompt below only has to say *when* to use them,
   * not how to phrase what comes back.
   *
   * Needs PUBLIC_BASE_URL: Dograh calls these from its own servers, so the
   * address has to be one the internet can reach, which localhost is not.
   */
  async enableBooking(
    orgId: string,
  ): Promise<{ ok: boolean; detail: string; workflows: number[] }> {
    const base = this.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
    if (!base) {
      return {
        ok: false,
        detail:
          'PUBLIC_BASE_URL is not set, so the voice host has no address to reach the calendar on',
        workflows: [],
      };
    }
    let client: DograhClient;
    let pub: DograhPublic;
    try {
      ({ client, pub } = await this.clientFor(orgId));
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : 'no Dograh configured', workflows: [] };
    }

    const row = await this.row(orgId);
    const dialers = this.parseDialers(row?.dograhDialers ?? null);
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true, dograhWorkflowIds: true },
    });
    const workflows = [
      ...new Set(
        [
          pub.workflowId,
          pub.chatWorkflowId,
          dialers.inbound.workflowId,
          dialers.outbound.workflowId,
          // The centre's own answering workflows, whose calls the sync imports.
          ...(org?.dograhWorkflowIds ?? []),
        ].filter((id): id is number => typeof id === 'number'),
      ),
    ];
    if (workflows.length === 0) {
      return { ok: false, detail: 'This centre has no voice agent yet to give booking to', workflows };
    }

    const label = org?.name ?? 'Centre';
    const token = await this.calendar.ensureToken(orgId);
    const root = `${base}/api/public/calendar/${token}`;

    try {
      const [availability, book] = await Promise.all([
        client.ensureHttpTool({
          name: `${label} — check availability`.slice(0, 80),
          description:
            'Find free appointment times. Call this before offering or confirming any time. ' +
            'The response includes a `speech` sentence listing free times — read it out.',
          method: 'GET',
          url: `${root}/availability`,
          parameters: [
            {
              name: 'date',
              type: 'string',
              description:
                "The day the caller wants — YYYY-MM-DD, or their own words such as 'tomorrow' or " +
                "'next Tuesday'. Leave empty for the next day with openings. The response's `today` " +
                'field is the current date.',
              required: false,
            },
          ],
        }),
        client.ensureHttpTool({
          name: `${label} — book appointment`.slice(0, 80),
          description:
            'Book an appointment once the caller has chosen a free time and given their name and ' +
            'phone number. The response includes a `speech` sentence — read it out; if it says ' +
            'the time is taken, offer the alternatives it lists.',
          method: 'POST',
          url: `${root}/book`,
          parameters: [
            { name: 'name', type: 'string', description: "The caller's full name.", required: true },
            {
              name: 'phone',
              type: 'string',
              description: "The caller's phone number, with country code if they give one.",
              required: true,
            },
            {
              name: 'start',
              type: 'string',
              description:
                'The chosen time exactly as the availability tool returned it, e.g. 2026-10-14 09:30.',
              required: true,
            },
            {
              name: 'notes',
              type: 'string',
              description: 'What the appointment is for, in a few words.',
              required: false,
            },
          ],
        }),
      ]);

      const text = [
        'You can book appointments in the calendar. You do not know today\'s date; the check',
        'availability tool tells you (its `today` field).',
        '- When someone wants an appointment, call the check availability tool with the day they',
        "  asked for, in their own words if that is easiest (\"tomorrow\", \"next Tuesday\"), and offer",
        '  two or three of the times it returns.',
        '- Every time the caller mentions a different day, call check availability again for that',
        '  day. Never say a day is full or unavailable unless the tool just told you so.',
        '- If they ask for a time near one on offer, offer the closest times; never confirm a time',
        '  the tool did not return.',
        '- Once they have chosen a time, collect their full name and phone number (skip any they',
        '  already gave), read the day and time back, then call the book appointment tool with the',
        '  chosen slot exactly as the tool listed it, and read out its confirmation.',
        '- If booking fails, say so plainly and offer the alternatives it gives.',
      ].join('\n');

      for (const id of workflows) {
        await client.attachTools(id, [availability, book], { marker: BOOKING_MARKER, text });
      }
      this.log.log(`dograh: booking tools on workflows ${workflows.join(', ')} for org=${orgId}`);
      return {
        ok: true,
        detail: `Booking is on for ${workflows.length} agent${workflows.length === 1 ? '' : 's'}`,
        workflows,
      };
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'Dograh refused the booking tools',
        workflows,
      };
    }
  }

  /**
   * Place a demo call: the centre's own agent rings a number an operator typed.
   *
   * Unlike ringVisitor this reports its failure, because somebody is watching a
   * form and waiting to see a phone light up. It is also the one outbound path
   * that bypasses the dialler entirely — no campaign, no pacing, no opt-out
   * list — which is why it is ADMIN-only and rate-limited at the controller.
   */
  /* =========================== demo call dialers =========================== */

  private parseDialers(raw: Prisma.JsonValue | null): DograhDialers {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...BLANK_DIALERS };
    const parsed = DograhDialers.safeParse(raw);
    if (!parsed.success) {
      // Same reasoning as parsePublic: an unreadable config must not 500 the
      // one page where it can be fixed.
      this.log.warn('Setting.dograhDialers did not parse; treating as unconfigured');
      return { ...BLANK_DIALERS };
    }
    return parsed.data;
  }

  /**
   * The three slots, plus whatever is needed to configure them.
   *
   * The workflow list is fetched here rather than by a second request from the
   * page, so a Dograh that is down produces one card saying so instead of three
   * empty pickers and a separate silent failure. It is also why a listing
   * failure is a field rather than a thrown error: the stored config is still
   * worth rendering when Dograh is unreachable.
   */
  async dialersView(orgId: string): Promise<DemoCallsView> {
    const row = await this.row(orgId);
    const dialers = this.parseDialers(row?.dograhDialers ?? null);
    // Counts the platform setting and the deployment's key, not just the centre's.
    const { baseUrl, key } = await this.resolve(row, { safe: true });
    const connected = Boolean(baseUrl && key);

    let workflows: DemoCallsView['workflows'] = [];
    let workflowsError: string | null = null;
    if (connected) {
      try {
        workflows = (await new DograhClient(baseUrl!, key!).listWorkflows()).map((w) => ({
          id: w.id,
          name: w.name,
          status: w.status,
        }));
      } catch (e) {
        workflowsError = e instanceof Error ? e.message : 'Dograh did not return a workflow list';
      }
    }

    return {
      dograhConnected: connected,
      baseUrl,
      workflows,
      workflowsError,
      updatedAt: row?.dograhUpdatedAt ?? null,
      build: { status: row?.enrichStatus ?? 'none', error: row?.enrichError ?? null },
      dialers: DEMO_DIALER_KINDS.map((kind) => {
        const c = dialers[kind];
        // The operator connects Dograh from the platform's Voice panel — the
        // tenant can no longer store a key — and the agents build on their own
        // once it is connected, so there is no second step to point at.
        const blockedReason = !connected
          ? 'This centre has no Dograh connected yet. Your platform operator connects it from the Voice panel, and its agents build automatically once it is.'
          : !c.workflowId
            ? 'No agent chosen for this slot.'
            : !c.workflowUuid
              ? 'Dograh did not return a uuid for that agent — choose it again.'
              : !c.enabled
                ? null
                : null;
        return {
          kind,
          ...c,
          ready: connected && Boolean(c.workflowUuid) && c.enabled,
          canWebCall: connected && Boolean(c.workflowId) && c.enabled,
          blockedReason,
        };
      }),
    };
  }

  /**
   * Point one slot at a workflow, or switch it on and off.
   *
   * The uuid is resolved at save time, not at dial time. Dograh only returns it
   * from `/workflow/fetch`, so looking it up per call would add a round trip to
   * every demo — and, worse, would fail at the moment someone is standing in
   * front of a client rather than at the moment they were configuring it.
   */
  async saveDialer(orgId: string, input: SaveDemoDialerInput): Promise<DemoCallsView> {
    const row = await this.row(orgId);
    const dialers = this.parseDialers(row?.dograhDialers ?? null);
    const current = dialers[input.kind];

    let next: DemoDialerConfig = { ...current };

    if (input.workflowId !== undefined) {
      if (input.workflowId === null) {
        next = { ...next, workflowId: null, workflowUuid: '', workflowName: '' };
      } else if (input.workflowId !== current.workflowId) {
        const { client } = await this.clientFor(orgId);
        const [uuid, list] = await Promise.all([
          client.workflowUuid(input.workflowId).catch(() => ''),
          client.listWorkflows().catch(() => [] as Awaited<ReturnType<DograhClient['listWorkflows']>>),
        ]);
        if (!uuid) {
          throw new BadGatewayException(
            `Dograh has no uuid for workflow ${input.workflowId}, so it cannot be dialled. Pick another.`,
          );
        }
        next = {
          ...next,
          workflowId: input.workflowId,
          workflowUuid: uuid,
          workflowName: list.find((w) => w.id === input.workflowId)?.name ?? '',
        };
        await this.registerForImport(orgId, client, [input.workflowId]);
      }
    }

    if (input.enabled !== undefined) next.enabled = input.enabled;

    await this.prisma.setting.update({
      where: { orgId },
      data: { dograhDialers: { ...dialers, [input.kind]: next } as Prisma.InputJsonValue },
    });

    return this.dialersView(orgId);
  }

  /**
   * The browser-call script for one slot, minting an embed token if needed.
   *
   * ## Why this never re-mints the landing page's token
   *
   * `POST /workflow/{id}/embed-token` is create-or-*update*: one token per
   * workflow. Minting again for a workflow that already has one overwrites its
   * settings, which is how chat once silently turned the voice widget into a
   * chat widget. A demo slot very often points at the same workflow the landing
   * page uses, so this reuses an existing token wherever one exists — the
   * landing page's first, then another slot's — and only mints when the
   * workflow genuinely has none of ours.
   *
   * When it does mint, it mints with exactly the settings `mintPair` uses for
   * voice. Identical settings make a re-mint a no-op in effect rather than a
   * change nobody asked for.
   */
  async webCallScript(
    orgId: string,
    kind: DemoDialerKind,
  ): Promise<{ ok: boolean; detail: string; scriptSrc: string | null }> {
    const row = await this.row(orgId);
    const { baseUrl } = await this.resolve(row, { safe: true });
    const dialers = this.parseDialers(row?.dograhDialers ?? null);
    const slot = dialers[kind];
    const label = DEMO_DIALER_LABELS[kind].label.toLowerCase();

    if (!slot.enabled) {
      return { ok: false, detail: `The ${label} dialer is switched off.`, scriptSrc: null };
    }
    if (!slot.workflowId) {
      return { ok: false, detail: `No agent is set for the ${label} dialer yet.`, scriptSrc: null };
    }
    if (!baseUrl) {
      return { ok: false, detail: 'No Dograh host is configured for this centre.', scriptSrc: null };
    }

    const build = (token: string) => {
      const src = dograhWidgetSrc(baseUrl, token);
      return src
        ? { ok: true, detail: 'Ready to talk.', scriptSrc: src }
        : {
            ok: false,
            detail: 'Could not build a widget URL from this centre’s Dograh host.',
            scriptSrc: null,
          };
    };

    if (slot.embedToken) return build(slot.embedToken);

    // The landing page's token, when this slot points at the same agent.
    const pub = this.parsePublic(row?.dograhPublic ?? null);
    let token =
      pub.workflowId === slot.workflowId && pub.embedToken ? pub.embedToken : '';

    // Another slot's, when two slots share an agent.
    if (!token) {
      token =
        DEMO_DIALER_KINDS.map((k) => dialers[k])
          .find((d) => d.workflowId === slot.workflowId && d.embedToken)?.embedToken ?? '';
    }

    if (!token) {
      let client: DograhClient;
      try {
        ({ client } = await this.clientFor(orgId));
      } catch (e) {
        return {
          ok: false,
          detail: e instanceof Error ? e.message : 'no Dograh configured',
          scriptSrc: null,
        };
      }
      try {
        const minted = await client.createEmbedToken(slot.workflowId, this.allowedDomains(), {
          widgetType: 'voice',
          buttonText: DOGRAH_WIDGET_BUTTON_TEXT,
          callToActionText: 'Click to speak to us now',
        });
        if (!minted.token) throw new Error('Dograh returned no token');
        token = minted.token;
      } catch (e) {
        return {
          ok: false,
          detail: e instanceof Error ? e.message : 'Dograh refused to mint an embed token',
          scriptSrc: null,
        };
      }
    }

    await this.prisma.setting.update({
      where: { orgId },
      data: {
        dograhDialers: {
          ...dialers,
          [kind]: { ...slot, embedToken: token },
        } as Prisma.InputJsonValue,
      },
    });

    return build(token);
  }

  /** Ring a number with one slot's agent. */
  async placeDialerCall(
    orgId: string,
    kind: DemoDialerKind,
    phoneE164: string,
    note?: string,
  ): Promise<{ ok: boolean; detail: string; workflowRunId: number | null }> {
    const row = await this.row(orgId);
    const slot = this.parseDialers(row?.dograhDialers ?? null)[kind];

    if (!slot.enabled) {
      return {
        ok: false,
        detail: `The ${DEMO_DIALER_LABELS[kind].label.toLowerCase()} dialer is switched off for this centre.`,
        workflowRunId: null,
      };
    }
    if (!slot.workflowUuid) {
      return {
        ok: false,
        detail: `No agent is set for the ${DEMO_DIALER_LABELS[kind].label.toLowerCase()} dialer yet.`,
        workflowRunId: null,
      };
    }

    let client: DograhClient;
    try {
      ({ client } = await this.clientFor(orgId));
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'no Dograh configured',
        workflowRunId: null,
      };
    }

    try {
      const run = await client.demoCall(
        slot.workflowUuid,
        phoneE164,
        note ? { note } : undefined,
      );
      this.log.log(`dograh: ${kind} demo call ${run.workflow_run_name} org=${orgId} -> ${phoneE164}`);
      return {
        ok: true,
        detail: `Calling ${phoneE164} now — ${slot.workflowName || 'the agent'} speaks as soon as it is picked up.`,
        workflowRunId: run.workflow_run_id ?? null,
      };
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'Dograh refused the call',
        workflowRunId: null,
      };
    }
  }

  async demoCall(
    orgId: string,
    phoneE164: string,
    note?: string,
  ): Promise<{ ok: boolean; detail: string; workflowRunId: number | null }> {
    let client: DograhClient;
    let pub: DograhPublic;
    try {
      ({ client, pub } = await this.clientFor(orgId));
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'no Dograh configured',
        workflowRunId: null,
      };
    }
    if (!pub.workflowUuid) {
      return {
        ok: false,
        detail:
          'This centre has no agent uuid on record, so a call cannot be placed. Re-run the website ' +
          'setup, or pick the agent again in the Voice agent card.',
        workflowRunId: null,
      };
    }
    try {
      const run = await client.demoCall(pub.workflowUuid, phoneE164, note ? { note } : undefined);
      this.log.log(`dograh: demo call ${run.workflow_run_name} org=${orgId} -> ${phoneE164}`);
      return {
        ok: true,
        detail: `Calling ${phoneE164} now — the agent answers as soon as it is picked up.`,
        workflowRunId: run.workflow_run_id ?? null,
      };
    } catch (e) {
      return {
        ok: false,
        detail: e instanceof Error ? e.message : 'Dograh refused the call',
        workflowRunId: null,
      };
    }
  }

  /**
   * Ring a visitor who left their number.
   *
   * Never throws into the lead path: a callback request that Dograh could not
   * place must still be captured, because the lead is the thing of value and a
   * person can call them back. The failure is logged, not surfaced as a form
   * error the visitor can do nothing about.
   */
  async ringVisitor(
    orgId: string,
    phoneE164: string,
    kind: 'outbound' | 'info' = 'outbound',
  ): Promise<boolean> {
    try {
      const { client, pub } = await this.clientFor(orgId);
      if (!dograhOffersCallback(pub.callMode)) return false;
      /*
       * The slot's agent when it has one. A callback with no outbound agent
       * falls back to the page's own, which is what it always did; an info
       * call has no such fallback — the page's agent would answer a question
       * nobody asked rather than deliver anything.
       */
      const slot = this.parseDialers((await this.row(orgId))?.dograhDialers ?? null)[kind];
      const workflowId =
        slot.enabled && slot.workflowId
          ? slot.workflowId
          : kind === 'outbound'
            ? pub.workflowId
            : null;
      if (!workflowId) return false;
      await client.initiateCall(workflowId, phoneE164);
      this.log.log(`dograh: ${kind} call queued org=${orgId} workflow=${workflowId}`);
      return true;
    } catch (e) {
      this.log.warn(
        `dograh: callback NOT placed for org=${orgId} — ${e instanceof Error ? e.message : e}`,
      );
      return false;
    }
  }
}
