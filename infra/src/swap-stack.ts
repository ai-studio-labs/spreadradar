import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager'
import { AllowedMethods, CachePolicy, Distribution, OriginProtocolPolicy, PriceClass, ViewerProtocolPolicy } from 'aws-cdk-lib/aws-cloudfront'
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins'
import { BlockPublicAccess, Bucket } from 'aws-cdk-lib/aws-s3'
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment'
import type { Construct } from 'constructs'

// swap.ailabs.it.com — the archived avax-router's swap widget, hosted as a
// lab property (portfolio piece + working partner-fee integration). Static
// build of dex-router/packages/demo-app output (public-/). Quotes come from
// the live Cloudflare Worker API, not this stack. Cert requested via CLI,
// DNS-validated at Namecheap, attached by ARN (us-east-1 for CloudFront).
const SWAP_DOMAIN = 'swap.ailabs.it.com'
const SWAP_CERT_ARN = 'arn:aws:acm:us-east-1:904653451835:certificate/93536170-0d9c-4021-8f31-cb764eb79483'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export class SwapSiteStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    const site = new Bucket(this, 'SwapBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ACLS,
      publicReadAccess: true,
      websiteIndexDocument: 'index.html',
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    })

    const cdn = new Distribution(this, 'SwapCdn', {
      defaultRootObject: 'index.html',
      priceClass: PriceClass.PRICE_CLASS_100,
      domainNames: [SWAP_DOMAIN],
      certificate: Certificate.fromCertificateArn(this, 'SwapCert', SWAP_CERT_ARN),
      defaultBehavior: {
        origin: new HttpOrigin(site.bucketWebsiteDomainName, {
          protocolPolicy: OriginProtocolPolicy.HTTP_ONLY,
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      },
    })

    new BucketDeployment(this, 'SwapContent', {
      sources: [Source.asset(path.join(HERE, '../public-swap'))],
      destinationBucket: site,
      distribution: cdn,
      distributionPaths: ['/*'],
    })

    new CfnOutput(this, 'SwapUrl', { value: `https://${SWAP_DOMAIN}` })
    new CfnOutput(this, 'SwapCdnDomain', { value: cdn.distributionDomainName })
  }
}
