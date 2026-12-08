import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager'
import { AllowedMethods, CachePolicy, Distribution, OriginProtocolPolicy, PriceClass, ViewerProtocolPolicy } from 'aws-cdk-lib/aws-cloudfront'
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins'
import { BlockPublicAccess, Bucket } from 'aws-cdk-lib/aws-s3'
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment'
import type { Construct } from 'constructs'

// The ailabs.it.com landing page — the lab's public home. DNS lives at
// Namecheap, so the ACM cert was requested via CLI and DNS-validated with
// CNAMEs there; the stack attaches it by ARN (must stay us-east-1 for
// CloudFront). Apex can't CNAME per DNS rules: Namecheap ALIAS record points
// the apex at the CloudFront domain, www gets a plain CNAME.
const APEX_DOMAIN = 'ailabs.it.com'
const WWW_DOMAIN = 'www.ailabs.it.com'
const SITE_CERT_ARN = 'arn:aws:acm:us-east-1:904653451835:certificate/21286127-e26d-4558-b42e-1a79107ec4d1'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export class AilabsSiteStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    const site = new Bucket(this, 'SiteBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ACLS,
      publicReadAccess: true,
      websiteIndexDocument: 'index.html',
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    })

    const cdn = new Distribution(this, 'SiteCdn', {
      defaultRootObject: 'index.html',
      priceClass: PriceClass.PRICE_CLASS_100,
      domainNames: [APEX_DOMAIN, WWW_DOMAIN],
      certificate: Certificate.fromCertificateArn(this, 'SiteCert', SITE_CERT_ARN),
      defaultBehavior: {
        origin: new HttpOrigin(site.bucketWebsiteDomainName, {
          protocolPolicy: OriginProtocolPolicy.HTTP_ONLY,
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      },
    })

    new BucketDeployment(this, 'SiteContent', {
      sources: [Source.asset(path.join(HERE, '../public-ailabs'))],
      destinationBucket: site,
      distribution: cdn,
      distributionPaths: ['/*'],
    })

    new CfnOutput(this, 'SiteUrl', { value: `https://${APEX_DOMAIN}` })
    new CfnOutput(this, 'SiteCdnDomain', { value: cdn.distributionDomainName })
  }
}
