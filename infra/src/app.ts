import { App } from 'aws-cdk-lib'
import { AilabsSiteStack } from './ailabs-stack.js'
import { SpreadRadarStack } from './stack.js'
import { SwapSiteStack } from './swap-stack.js'
import { TraderStack } from './trader-stack.js'

const app = new App()

new SpreadRadarStack(app, `SpreadRadar-${process.env.DEPLOY_ENV ?? 'dev'}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
  description: 'SpreadRadar: cross-venue prediction-market spread scanner (poller + alerter + S3 data lake)',
})

new AilabsSiteStack(app, 'AilabsSite', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
  description: 'ailabs.it.com — the lab landing page (S3 + CloudFront)',
})

new SwapSiteStack(app, 'SwapSite', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
  description: 'swap.ailabs.it.com — avax-router swap widget hosting (S3 + CloudFront)',
})

new TraderStack(app, 'TraderStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
  description:
    'Cloud micro-arb trader: daily BTC-window Fargate task on EventBridge Scheduler (schedule deploys disabled)',
})
