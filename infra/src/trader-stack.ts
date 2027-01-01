import { CfnOutput, Duration, RemovalPolicy, Stack, TimeZone, type StackProps } from 'aws-cdk-lib'
import { Vpc, SubnetType, SecurityGroup } from 'aws-cdk-lib/aws-ec2'
import { Cluster, ContainerImage, CpuArchitecture, FargateTaskDefinition, LogDrivers, OperatingSystemFamily, Secret as EcsSecret } from 'aws-cdk-lib/aws-ecs'
import { Repository } from 'aws-cdk-lib/aws-ecr'
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs'
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler'
import { EcsRunFargateTask } from 'aws-cdk-lib/aws-scheduler-targets'
import { Secret } from 'aws-cdk-lib/aws-secretsmanager'
import { BlockPublicAccess, Bucket, StorageClass } from 'aws-cdk-lib/aws-s3'
import type { Construct } from 'constructs'

// Secrets live in Secrets Manager, created/updated out-of-band (scripts/push-trader-secrets.sh)
// so no value ever enters a template. Both are trader-dedicated: rotating them never touches
// the scanner poller's Polymarket US key.
const KALSHI_SECRET_NAME = 'spreadradar/trader-kalshi-api' // {keyId, privateKeyPem}
const PM_US_SECRET_NAME = 'spreadradar/trader-pm-us-api' // {keyId, secretKey}
// Shared with the alerter Lambda (send-only): the trader gets read access to post
// live-attempt notifications to the public free channel.
const TELEGRAM_SECRET_NAME = 'spreadradar/telegram-bot-token' // plain string
const TELEGRAM_FREE_CHANNEL = '@spreadradarmonster_free'

/**
 * The cloud micro-arb trader: the daily BTC 5pm-ET settlement window, run on Fargate instead of
 * the operator's laptop. EventBridge Scheduler starts one task at 12:44 PM PT (America/Los_Angeles
 * — DST-safe); the container self-exits after its --duration, so Fargate bills ~1.5 h/day.
 *
 * Arming model (operator decision 2026-12-21 #4): the schedule IS the standing go for the daily
 * BTC window only. The container runs cloud-entry.ts, which tripwires the ladder, sets
 * ARB_CLOUD_SCHEDULED=true, and keeps every other lock (non-sports, $5 clip, ≤3 attempts,
 * $15 daily loss, auto-unwind). The schedule deploys DISABLED — enable with
 * `scripts/trader-cloud-pause.sh enable` after the operator's go for cloud live.
 *
 * Networking: public-only VPC, no NAT gateway (free); the task needs outbound 443/WSS only and
 * gets a public IP. Compute: ARM64 (Graviton) — the image has no native dependencies.
 */
export class TraderStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    const enabled = this.node.tryGetContext('traderScheduleEnabled') === '1'
    // A schedule must never fire while a manual local live session is armed: deploys default to
    // DISABLED; scripts/trader-cloud-pause.sh toggles the live switch.
    const scheduleEnabled = enabled

    const vpc = new Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      subnetConfiguration: [{ name: 'public', subnetType: SubnetType.PUBLIC }],
    })
    const cluster = new Cluster(this, 'Cluster', { vpc, clusterName: 'spreadradar-trader' })

    const repo = new Repository(this, 'TraderRepo', {
      repositoryName: 'spreadradar-trader',
      lifecycleRules: [{ maxImageCount: 10 }],
    })

    // Receipts land here when the container exits (ledger + session jsonl). RETAIN like the lake.
    const runs = new Bucket(this, 'TraderRuns', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      enforceSSL: true,
      lifecycleRules: [{ transitions: [{ storageClass: StorageClass.INTELLIGENT_TIERING, transitionAfter: Duration.days(30) }] }],
      removalPolicy: RemovalPolicy.RETAIN,
    })

    const logGroup = new LogGroup(this, 'TraderLogs', {
      logGroupName: '/spreadradar/trader',
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY, // regenerable from the runs bucket
    })

    const kalshiSecret = Secret.fromSecretNameV2(this, 'TraderKalshiApi', KALSHI_SECRET_NAME)
    const pmUsSecret = Secret.fromSecretNameV2(this, 'TraderPmUsApi', PM_US_SECRET_NAME)
    const telegramSecret = Secret.fromSecretNameV2(this, 'TraderTelegramToken', TELEGRAM_SECRET_NAME)

    const taskDef = new FargateTaskDefinition(this, 'TraderTask', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    })
    runs.grantReadWrite(taskDef.taskRole)
    kalshiSecret.grantRead(taskDef.obtainExecutionRole())
    pmUsSecret.grantRead(taskDef.obtainExecutionRole())
    telegramSecret.grantRead(taskDef.obtainExecutionRole())

    taskDef.addContainer('trader', {
      image: ContainerImage.fromEcrRepository(repo, 'latest'),
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: 'daily' }),
      environment: {
        TRADER_RUNS_BUCKET: runs.bucketName,
        // Operator 2026-12-23: window extended through the 6/7/8 PM ET hourly BTC settlements
        // (4 settlement events/session) — attempts 3 → 6, $15 daily-loss breaker UNCHANGED.
        TRADER_MAX_ATTEMPTS: '6',
        // Proof-stage capital step (operator 2026-12-27 "full go — raise limits appropriately",
        // proof stage COMPLETE: 4 reconciled two-legged trades, settlement requirement met):
        // clip $5 → $10/leg, day-loss wall $15 → $30, unwind-drag breaker $1 → $2 — same
        // posture on the doubled bankroll (Kalshi $20.91 / PM US $17.38; shard 2 funded to
        // ~$17.44). live.ts reads TRADER_MAX_DAILY_LOSS_USD; clip/drag are runner/cloud-entry envs.
        TRADER_CLIP_USD: '10',
        TRADER_MAX_ATTEMPTS_PER_LADDER: '3',
        TRADER_MAX_DAILY_LOSS_USD: '30',
        TRADER_MAX_UNWIND_DRAG_USD: '2',
        // 12:44 PM PT start + 16260s = 5:15 PM PT hard backstop; the runner self-stops at the
        // last pair's close (8pm ET hourly = 5:00 PM PT) before this fires.
        TRADER_DURATION_SEC: '16260',
        // Live-attempt Telegram notifications (decision #4) — attempt class only, public channel.
        TELEGRAM_CHAT_ID: TELEGRAM_FREE_CHANNEL,
        // Maker-completion (profit-completion change 3, "the shout trade") — ARMED operator
        // 2026-12-26 after the Dec 26 window proved it: 4/5 live + 6/9 shadow signals qualified
        // (gross ≥4% AND worst-case net ≥1.5%); every PM IOC miss on a wide gap becomes a resting
        // completing quote (GTC, 25s TTL, makers pay $0). Guardrails unchanged: $30 breaker
        // (raised from $15 with the 2026-12-27 capital step), auto-unwind, kill switch. Set to
        // '0' to disarm without a redeploy of the image.
        TRADER_MAKER_COMPLETION: '1',
        // v0.93C: maker-side (rest-location) depth gate + v0.93B rest retries (1 = one re-rest
        // or IOC retry after a rest expiry, per the 2026-12-27 execution-quality spec).
        TRADER_MAKER_DEPTH_FACTOR: '1.5',
        TRADER_MAKER_RETRY: '1',
        // v0.96 (operator-directed 2026-12-28, from the Dec 28 unwind anatomy): the loss term is
        // drift over the naked-leg window, so halve the window — 25s rest + 25s retry held one
        // leg through the 6:50 AM crash (−$3.39 in 52s). 15s+15s caps the exposure at ~2/3.
        TRADER_MAKER_TTL_SEC: '15',
        // v0.98 taker-fallback (spec 2026-12-28): after the final rest expires, one fee-aware
        // taker completion attempt inside this velocity (6¢/10s vs the 2¢ entry gate — a
        // completed pair is hedged, so the completion threshold is deliberately looser).
        TRADER_TAKER_FALLBACK_MAX_VEL_C10: '6',
        // v0.97 (2026-12-28 evening incident): both near-expiry losses (8:57 PM PT −$8.95
        // settled-wrong, 9:57 PM PT −$1.59 unwind) were plans on markets expiring ~3 min out —
        // phantom books, no time to complete/unwind. No plan may ticket inside 15 min of the
        // pair's close. Set to '0' to disable without an image redeploy.
        TRADER_MIN_MINUTES_TO_CLOSE: '15',
        // v1.00 size-to-depth (operator go 2026-12-31, overnight-shadow receipts: 13/13 gate
        // events correctly rejected as below the $2 floor, zero false resizes, zero errors).
        // Depth-gate misses downsize to floor(displayedDepth ÷ factor) contracts instead of
        // rejecting — strictly additive (resized tickets pass the same margin gates). Set '0'
        // to disarm without an image redeploy.
        TRADER_SIZE_TO_DEPTH: '1',
        TRADER_MIN_TICKET_NOTIONAL_USD: '2',
        // Continuous hourly tasks (v0.90) may anchor on ONE real hourly — their window IS the
        // ladder. The flagship's extended window keeps the stricter daily/2-hourly anchor.
        TRADER_ALLOW_SINGLE_HOURLY: '1',
        TZ: 'America/Los_Angeles', // the ladder date and the phrase of record are PT
      },
      secrets: {
        TELEGRAM_BOT_TOKEN: EcsSecret.fromSecretsManager(telegramSecret),
        KALSHI_KEY_ID: EcsSecret.fromSecretsManager(kalshiSecret, 'keyId'),
        KALSHI_PRIVATE_KEY_PEM: EcsSecret.fromSecretsManager(kalshiSecret, 'privateKeyPem'),
        POLYMARKET_US_KEY_ID: EcsSecret.fromSecretsManager(pmUsSecret, 'keyId'),
        POLYMARKET_US_SECRET_KEY: EcsSecret.fromSecretsManager(pmUsSecret, 'secretKey'),
      },
    })

    const sg = new SecurityGroup(this, 'TraderSg', {
      vpc,
      allowAllOutbound: true,
      description: 'trader: outbound-only (venue APIs + NTP); no inbound',
    })

    const schedule = new Schedule(this, 'DailyBtcWindow', {
      scheduleName: 'spreadradar-trader-daily-btc-window',
      schedule: ScheduleExpression.cron({
        minute: '44',
        hour: '12',
        timeZone: TimeZone.of('America/Los_Angeles'),
      }),
      enabled: scheduleEnabled,
      description:
        'Arm the cloud micro-arb trader for the daily BTC 5pm ET settlement window ' +
        '(operator decision 2026-12-21 #4; non-sports, $5 clip, caps + loss breaker enforced in-runner)',
      target: new EcsRunFargateTask(cluster, {
        taskDefinition: taskDef,
        vpcSubnets: { subnetType: SubnetType.PUBLIC },
        securityGroups: [sg],
        assignPublicIp: true,
      }),
    })

    // v0.90 continuous operation (operator 2026-12-26, "lets build this"): a fresh task every
    // hour AFTER the flagship window (13:02–23:02 PT) — the auto-ladder discovers whichever
    // hourly ladders are actually live (verified: suffixes run well past 8 PM ET), arms them,
    // and the task dies at its last pair's settlement. The $15 breaker is shared across all
    // tasks via the day-PNL seed. Same locks as the flagship: non-sports, $10 clip (raised from
    // $5 in the 2026-12-27 capital step), maker mode, breakers, kill switch.
    // auto-unwind, circuit breakers. Coverage 12:44 PM–11 PM PT today; overnight slots in v0.91.
    const hourlyEnabled = this.node.tryGetContext('traderHourlyScheduleEnabled') === '1'
    const hourlySchedule = new Schedule(this, 'HourlyBtcLadder', {
      scheduleName: 'spreadradar-trader-hourly-btc-ladder',
      // v0.91.1 (approved 2026-12-27): 0–23 PT — full-day coverage. Hourlies for the early-ET
      // block lazy-create; discovery already handles unlisted slots (receipt, never trade), so
      // the first overnight runs double as the suffix census. Cost ≈ $0.25/night max.
      schedule: ScheduleExpression.cron({
        minute: '2',
        hour: '0-23',
        timeZone: TimeZone.of('America/Los_Angeles'),
      }),
      enabled: hourlyEnabled,
      description:
        'Continuous hourly BTC-ladder sessions (operator 2026-12-26): auto-discover live hourly ' +
        'ladders, trade them until settlement, receipts per ladder. Shares the calendar-day loss breaker.',
      target: new EcsRunFargateTask(cluster, {
        taskDefinition: taskDef,
        vpcSubnets: { subnetType: SubnetType.PUBLIC },
        securityGroups: [sg],
        assignPublicIp: true,
      }),
    })

    // ── v1.04 "Daylight" — the first non-BTC universe (operator 2027-01-01) ──────────────
    // Jan-2027 FOMC pairs (CURATED_PAIRS, resolution-audited 2026-12-19) reprice on EVENTS,
    // not an index — gaps persist for seconds-to-minutes, which is where our maker-completion
    // mechanics excel. Two structural overrides vs the BTC task def:
    //   • TRADER_MAX_VELOCITY_CENTS_PER_10S / TAKER_FALLBACK vel = 100 — the velocity proxy is
    //     BTC-driven; gating event books on BTC tape wrongly rejects slow-venue plans (the
    //     receipts still log vel for review).
    //   • TRADER_MIN_TICKET_NOTIONAL_USD = 1.50 — slow books legitimately ticket smaller
    //     (2 contracts of a ~80¢ Fed share); the $2 BTC floor dust-rejects them.
    // HIKE25-K-US is deliberately excluded: the operator's frozen PM position (20 NO, "25 bps
    // Increase") lives on that market — no entanglement with the inventory/baseline tracking.
    // SHADOW-FIRST per doctrine: the schedule fires with --shadow; receipts earn the operator's
    // live go; flip with -c traderMacroLive=1 (a deploy; the confirmation is re-logged).
    const macroEnabled = this.node.tryGetContext('traderMacroScheduleEnabled') === '1'
    const macroLive = this.node.tryGetContext('traderMacroLive') === '1'

    const macroTaskDef = new FargateTaskDefinition(this, 'MacroTask', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    })
    runs.grantReadWrite(macroTaskDef.taskRole)
    kalshiSecret.grantRead(macroTaskDef.obtainExecutionRole())
    pmUsSecret.grantRead(macroTaskDef.obtainExecutionRole())
    telegramSecret.grantRead(macroTaskDef.obtainExecutionRole())

    macroTaskDef.addContainer('trader', {
      image: ContainerImage.fromEcrRepository(repo, 'latest'),
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: 'macro' }),
      // Explicit --event selection: cloud-entry v1.00b skips the BTC tripwire/auto-ladder/claims
      // and the runner watches exactly these curated pairs (shadow → receipts → operator go).
      command: [
        'npx',
        'tsx',
        'apps/executor/src/micro-arb/cloud-entry.ts',
        '--event',
        'FED-JAN-2027-NOCHANGE-K-US',
        '--event',
        'FED-JAN-2027-HIKE50-K-US',
        ...(macroLive ? [] : ['--shadow']),
      ],
      environment: {
        TRADER_RUNS_BUCKET: runs.bucketName,
        // New universe, small clip per doctrine (same posture as the BTC proof stage).
        TRADER_CLIP_USD: '5',
        TRADER_MAX_ATTEMPTS: '6',
        TRADER_MAX_ATTEMPTS_PER_LADDER: '3',
        // The calendar-day wall is shared with the BTC fleet via the day-PNL seed (both task
        // defs write the same live ledger family in live mode; shadow never touches it).
        TRADER_MAX_DAILY_LOSS_USD: '30',
        TRADER_MAX_UNWIND_DRAG_USD: '2',
        // 06:07 PT fire + 12h — one continuous daytime window (Fed books don't expire hourly;
        // news flow concentrates in the US day). The runner self-stops at --duration.
        TRADER_DURATION_SEC: '43200',
        TELEGRAM_CHAT_ID: TELEGRAM_FREE_CHANNEL,
        TRADER_MAKER_COMPLETION: '1',
        TRADER_MAKER_TTL_SEC: '15',
        TRADER_MAKER_DEPTH_FACTOR: '1.5',
        TRADER_MAKER_RETRY: '1',
        TRADER_TAKER_FALLBACK_MAX_VEL_C10: '100',
        TRADER_MIN_MINUTES_TO_CLOSE: '15',
        TRADER_SIZE_TO_DEPTH: '1',
        TRADER_MIN_TICKET_NOTIONAL_USD: '1.5',
        TRADER_MAX_VELOCITY_CENTS_PER_10S: '100',
        TZ: 'America/Los_Angeles',
      },
      secrets: {
        TELEGRAM_BOT_TOKEN: EcsSecret.fromSecretsManager(telegramSecret),
        KALSHI_KEY_ID: EcsSecret.fromSecretsManager(kalshiSecret, 'keyId'),
        KALSHI_PRIVATE_KEY_PEM: EcsSecret.fromSecretsManager(kalshiSecret, 'privateKeyPem'),
        POLYMARKET_US_KEY_ID: EcsSecret.fromSecretsManager(pmUsSecret, 'keyId'),
        POLYMARKET_US_SECRET_KEY: EcsSecret.fromSecretsManager(pmUsSecret, 'secretKey'),
      },
    })

    const macroSchedule = new Schedule(this, 'MacroFedWindow', {
      scheduleName: 'spreadradar-trader-macro-fed',
      schedule: ScheduleExpression.cron({
        minute: '7',
        hour: '6',
        timeZone: TimeZone.of('America/Los_Angeles'),
      }),
      enabled: macroEnabled,
      description:
        'Macro Fed shadow window (v1.04 Daylight, operator 2027-01-01): FED-JAN-2027 NOCHANGE + ' +
        'HIKE50 curated pairs, velocity-gate bypassed (event books), $1.50 floor, $5 clip. ' +
        'SHADOW until receipts earn the operator go; live flip = -c traderMacroLive=1.',
      target: new EcsRunFargateTask(cluster, {
        taskDefinition: macroTaskDef,
        vpcSubnets: { subnetType: SubnetType.PUBLIC },
        securityGroups: [sg],
        assignPublicIp: true,
      }),
    })

    new CfnOutput(this, 'TraderCluster', { value: cluster.clusterName })
    new CfnOutput(this, 'TraderRepoUri', { value: repo.repositoryUri })
    new CfnOutput(this, 'TraderRunsBucket', { value: runs.bucketName })
    new CfnOutput(this, 'TraderSchedule', { value: schedule.scheduleName })
    new CfnOutput(this, 'TraderScheduleEnabled', { value: String(scheduleEnabled) })
    new CfnOutput(this, 'TraderHourlySchedule', { value: hourlySchedule.scheduleName })
    new CfnOutput(this, 'TraderHourlyScheduleEnabled', { value: String(hourlyEnabled) })
    new CfnOutput(this, 'TraderMacroSchedule', { value: macroSchedule.scheduleName })
    new CfnOutput(this, 'TraderMacroScheduleEnabled', { value: String(macroEnabled) })
    new CfnOutput(this, 'TraderMacroLive', { value: String(macroLive) })
    new CfnOutput(this, 'TraderPublicSubnets', { value: vpc.publicSubnets.map((s) => s.subnetId).join(',') })
    new CfnOutput(this, 'TraderSecurityGroup', { value: sg.securityGroupId })
  }
}
