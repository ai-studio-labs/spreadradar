import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager'
import { AllowedMethods, CachePolicy, Distribution, OriginProtocolPolicy, PriceClass, ViewerProtocolPolicy } from 'aws-cdk-lib/aws-cloudfront'
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins'
import { Rule, Schedule } from 'aws-cdk-lib/aws-events'
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets'
import { Runtime } from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs'
import { RetentionDays } from 'aws-cdk-lib/aws-logs'
import { Secret } from 'aws-cdk-lib/aws-secretsmanager'
import { BlockPublicAccess, Bucket, StorageClass } from 'aws-cdk-lib/aws-s3'
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment'
import type { Construct } from 'constructs'

// Telegram channel wiring (not secret). The bot token itself lives in Secrets
// Manager under this name, created out-of-band so it never enters a template.
const TELEGRAM_SECRET_NAME = 'spreadradar/telegram-bot-token'
// Optional: Polymarket US Ed25519 API credentials {keyId, secretKey} — lifts
// UsPollerFn onto the authenticated 20 req/s per-key budget; falls back to keyless.
const PM_US_SECRET_NAME = 'spreadradar/polymarket-us-api'
// Optional: X API credentials as a JSON secret {apiKey, apiSecret, accessToken,
// accessTokenSecret}. The alerter enables X posting only if this exists.
const X_SECRET_NAME = 'spreadradar/x-api'
const TELEGRAM_FREE_CHANNEL = '@spreadradarmonster_free'
const TELEGRAM_PAID_CHANNEL = '-1005975332307'
// Custom domain for the receipts site. DNS lives at Namecheap (ailabs.it.com),
// so the ACM cert was requested via CLI and DNS-validated with a CNAME there;
// the stack attaches it by ARN. Must stay us-east-1 for CloudFront.
const PUBLIC_DOMAIN = 'spreadradar.ailabs.it.com'
const SITE_CERT_ARN = 'arn:aws:acm:us-east-1:904653451835:certificate/273850a1-2f19-4983-957f-d214bbb09d9e'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export class SpreadRadarStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    // The data lake — the moat. RETAIN: never auto-delete history.
    const lake = new Bucket(this, 'DataLake', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      enforceSSL: true,
      lifecycleRules: [
        { transitions: [{ storageClass: StorageClass.INTELLIGENT_TIERING, transitionAfter: Duration.days(30) }] },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    })

    const telegramSecret = Secret.fromSecretNameV2(this, 'TelegramBotToken', TELEGRAM_SECRET_NAME)
    const xSecret = Secret.fromSecretNameV2(this, 'XApiCredentials', X_SECRET_NAME)
    const pmUsSecret = Secret.fromSecretNameV2(this, 'PolymarketUsApi', PM_US_SECRET_NAME)

    // Public receipts page (M4): static site + log.json refreshed by the alerter.
    // Regenerable from the lake, so DESTROY is safe here — unlike the lake itself.
    const publicSite = new Bucket(this, 'PublicLogSite', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ACLS,
      publicReadAccess: true,
      websiteIndexDocument: 'index.html',
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    })
    new BucketDeployment(this, 'PublicSiteContent', {
      sources: [Source.asset(path.join(HERE, '../public'))],
      destinationBucket: publicSite,
    })

    // HTTPS front for the receipts page. S3 website endpoints are HTTP-only and
    // browsers auto-upgrading links to HTTPS hit a dead end — CloudFront
    // terminates TLS and proxies to the bucket over HTTP. Caching disabled:
    // log.json is republished every minute and receipts must never be stale.
    const publicCdn = new Distribution(this, 'PublicLogCdn', {
      defaultRootObject: 'index.html',
      priceClass: PriceClass.PRICE_CLASS_100,
      domainNames: [PUBLIC_DOMAIN],
      certificate: Certificate.fromCertificateArn(this, 'SiteCert', SITE_CERT_ARN),
      defaultBehavior: {
        origin: new HttpOrigin(publicSite.bucketWebsiteDomainName, {
          protocolPolicy: OriginProtocolPolicy.HTTP_ONLY,
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      },
    })

    const shared = {
      runtime: Runtime.NODEJS_22_X,
      timeout: Duration.seconds(60),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      logRetention: RetentionDays.ONE_WEEK,
    }

    // Scanner: one tick across all curated pairs per invocation.
    const pollerFn = new NodejsFunction(this, 'PollerFn', {
      ...shared,
      entry: path.join(HERE, '../../apps/ingest/src/lambda.ts'),
      environment: { DATA_BUCKET: lake.bucketName },
    })
    lake.grantReadWrite(pollerFn)

    new Rule(this, 'PollerSchedule', {
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(pollerFn)],
      description: 'SpreadRadar: run one scanner tick every minute',
    })

    // Polymarket US scanner: 1 tick/min normally; 10s bursts during live-game windows
    // (tip-15m .. tip+4h) to catch in-game dislocations that close in 5-15 seconds.
    const usPollerFn = new NodejsFunction(this, 'UsPollerFn', {
      ...shared,
      timeout: Duration.seconds(58),
      entry: path.join(HERE, '../../apps/ingest/src/us-lambda.ts'),
      environment: {
        DATA_BUCKET: lake.bucketName,
        LIVE_BURST_COUNT: '5',
        LIVE_BURST_INTERVAL_MS: '10000',
        LIVE_BUDGET_MS: '50000',
        PM_US_SECRET_ARN: pmUsSecret.secretArn,
      },
    })
    lake.grantReadWrite(usPollerFn)
    pmUsSecret.grantRead(usPollerFn)

    new Rule(this, 'UsPollerSchedule', {
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(usPollerFn)],
      description: 'SpreadRadar: Polymarket US pairs (1m idle, 10s live-game bursts)',
    })

    // Temporary 1s Kalshi × PM US capture for TNF Dec 17 (self-gated 21:15Z Dec 17 -> 05:15Z Dec 18).
    // Writes replayable us_tick JSONL under probes/tnf-1s/ticks/ only (no signals/alerts). Remove post-game.
    const probeFn = new NodejsFunction(this, 'ProbeFn', {
      ...shared,
      timeout: Duration.seconds(58),
      entry: path.join(HERE, '../../apps/ingest/src/tnf-probe-lambda.ts'),
      environment: {
        DATA_BUCKET: lake.bucketName,
        PM_US_SECRET_ARN: pmUsSecret.secretArn,
        PROBE_EVENT_KEY: 'NFL-SF-LAC-2026-12-17-K-US',
        PROBE_START_AT: '2026-12-17T21:15:00Z',
        PROBE_EXPIRES_AT: '2026-12-18T05:15:00Z',
        SAMPLES_PER_INVOCATION: '50',
        INTERVAL_MS: '1000',
        LIVE_BUDGET_MS: '50000',
      },
    })
    lake.grantReadWrite(probeFn)
    pmUsSecret.grantRead(probeFn)

    new Rule(this, 'ProbeSchedule', {
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(probeFn)],
      description: 'SpreadRadar: temporary 1s TNF capture probe (self-expires 2026-12-18T05:15Z)',
    })

    // Alerter: one dissemination cycle per invocation (instant paid / delayed free).
    const alerterFn = new NodejsFunction(this, 'AlerterFn', {
      ...shared,
      entry: path.join(HERE, '../../apps/alerter/src/lambda.ts'),
      environment: {
        DATA_BUCKET: lake.bucketName,
        TELEGRAM_SECRET_ARN: telegramSecret.secretArn,
        TELEGRAM_FREE_CHANNEL: TELEGRAM_FREE_CHANNEL,
        TELEGRAM_PAID_CHANNEL: TELEGRAM_PAID_CHANNEL,
        FREE_DELAY_MINUTES: '30',
        IN_GAME_X_COOLDOWN_MINUTES: '5',
        X_SECRET_ARN: xSecret.secretArn,
        PUBLIC_BUCKET: publicSite.bucketName,
        LOG_URL: `https://${PUBLIC_DOMAIN}`,
      },
    })
    lake.grantReadWrite(alerterFn)
    telegramSecret.grantRead(alerterFn)
    xSecret.grantRead(alerterFn)
    publicSite.grantWrite(alerterFn)

    new Rule(this, 'AlerterSchedule', {
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(alerterFn)],
      description: 'SpreadRadar: run one alert dissemination cycle every minute',
    })

    new CfnOutput(this, 'DataLakeBucket', { value: lake.bucketName })
    new CfnOutput(this, 'PollerFunction', { value: pollerFn.functionName })
    new CfnOutput(this, 'AlerterFunction', { value: alerterFn.functionName })
    new CfnOutput(this, 'PublicLogUrl', { value: `https://${PUBLIC_DOMAIN}` })
    new CfnOutput(this, 'PublicLogCdnDomain', { value: `https://${publicCdn.distributionDomainName}` })
  }
}
