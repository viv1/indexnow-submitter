#!/usr/bin/env node

import axios from 'axios';
import { program } from 'commander';
import * as fs from 'fs/promises';
import { parseString } from 'xml2js';
import { promisify } from 'util';
import { createLogger, format, transports } from 'winston';
import * as dotenv from 'dotenv';
import NodeCache from 'node-cache';

dotenv.config();

const parseXml = promisify(parseString);

const logger = createLogger({
  level: 'info',
  format: format.combine(
    format.timestamp(),
    format.json()
  ),
  transports: [
    new transports.Console(),
    new transports.File({ filename: 'indexnow.log' })
  ]
});

interface Config {
  engine: string;
  key: string;
  host: string;
  keyLocation: string;
  batchSize: number;
  rateLimit: number;
  cacheTTL: number;
}

const KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;
const MAX_BATCH_SIZE = 10000;

const defaultConfig: Config = {
  engine: 'api.indexnow.org',
  key: process.env.INDEXNOW_KEY || '',
  keyLocation: process.env.INDEXNOW_KEY_LOCATION || process.env.INDEXNOW_KEY_PATH || '',
  host: process.env.INDEXNOW_HOST || '',
  batchSize: 100,
  rateLimit: 1000,
  cacheTTL: 86400 // 24 hours
};

interface Analytics {
  totalSubmissions: number;
  successfulSubmissions: number;
  failedSubmissions: number;
  averageResponseTime: number;
}

class IndexNowSubmitter {
  private config: Config;
  private cache: NodeCache;
  private analytics: Analytics;
  private successfulBatches = 0;

  constructor(config: Partial<Config> = {}) {
    this.config = { ...defaultConfig, ...config };

    const missingConfig = [];
    if (!this.config.key) missingConfig.push('key');
    if (!this.config.host) missingConfig.push('host');

    if (missingConfig.length > 0) {
      throw new Error(`Missing required config: ${missingConfig.join(', ')}`);
    }

    if (!KEY_PATTERN.test(this.config.key)) {
      throw new Error(`Invalid key format: must be 8-128 characters, only alphanumeric and dashes allowed`);
    }

    if (this.config.host.includes('/')) {
      throw new Error('Invalid host: use a bare hostname such as example.com, without scheme or path');
    }

    if (!Number.isInteger(this.config.batchSize) || this.config.batchSize < 1) {
      throw new Error('batchSize must be a positive integer');
    }

    if (this.config.batchSize > MAX_BATCH_SIZE) {
      throw new Error(`batchSize cannot exceed ${MAX_BATCH_SIZE}`);
    }

    for (const option of ['rateLimit', 'cacheTTL'] as const) {
      if (!Number.isInteger(this.config[option]) || this.config[option] < 0) {
        throw new Error(`${option} must be a non-negative integer`);
      }
    }

    if (!this.config.keyLocation) {
      this.config.keyLocation = `https://${this.config.host}/${this.config.key}.txt`;
    }

    this.cache = new NodeCache({ stdTTL: this.config.cacheTTL });
    this.analytics = {
      totalSubmissions: 0,
      successfulSubmissions: 0,
      failedSubmissions: 0,
      averageResponseTime: 0
    };
  }

  public async delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async submitBatch(urls: string[], retryCount = 0): Promise<void> {
    if (urls.length === 0) return; // Don't submit empty batches

    const MAX_RETRIES = 3;
    const endpoint = `https://${this.config.engine}/IndexNow`;
    const payload = {
      host: this.config.host,
      key: this.config.key,
      keyLocation: this.config.keyLocation,
      urlList: urls
    };

    logger.info(`Submitting batch of ${urls.length} URLs`);
    logger.debug(`Batch URLs: ${urls.join(', ')}`);

    try {
      const startTime = Date.now();
      const response = await axios.post(endpoint, payload, {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        validateStatus: (status) => status < 500
      });
      const endTime = Date.now();

      if (response.status === 429) {
        if (retryCount >= MAX_RETRIES) {
          this.analytics.totalSubmissions += urls.length;
          this.analytics.failedSubmissions += urls.length;
          throw new Error('Rate limited: max retries exceeded');
        }
        const backoffMs = Math.pow(2, retryCount) * 1000;
        logger.warn(`Rate limited (429). Retrying in ${backoffMs}ms (attempt ${retryCount + 1}/${MAX_RETRIES})`);
        await this.delay(backoffMs);
        return this.submitBatch(urls, retryCount + 1);
      }

      if (response.status === 202) {
        logger.info(`Batch accepted (202): URLs received, key validation pending`);
      } else if (response.status === 200) {
        logger.info(`Batch submitted successfully: ${response.status}`);
      } else if (response.status >= 400) {
        this.analytics.totalSubmissions += urls.length;
        this.analytics.failedSubmissions += urls.length;
        const msg = `Submission failed with status ${response.status}`;
        logger.error(msg);
        throw new Error(msg);
      }

      this.updateAnalytics(urls.length, endTime - startTime);
    } catch (error: any) {
      if (error.message?.startsWith('Rate limited:') || error.message?.startsWith('Submission failed')) {
        throw error;
      }
      this.analytics.totalSubmissions += urls.length;
      this.analytics.failedSubmissions += urls.length;
      logger.error('Error submitting batch:', error);
      throw error;
    }
  }

  private updateAnalytics(urlCount: number, responseTime: number): void {
    this.analytics.totalSubmissions += urlCount;
    this.analytics.successfulSubmissions += urlCount;
    this.successfulBatches++;
    this.analytics.averageResponseTime =
      (this.analytics.averageResponseTime * (this.successfulBatches - 1) + responseTime) /
      this.successfulBatches;
  }

  private async processBatch(urls: string[]): Promise<void> {
    if (urls.length === 0) return; // Don't process empty batches

    const batch = urls.slice(0, this.config.batchSize);
    await this.submitBatch(batch);
    batch.forEach(url => this.cache.set(url, true));

    if (urls.length > this.config.batchSize) {
      await this.delay(this.config.rateLimit);
      await this.processBatch(urls.slice(this.config.batchSize));
    }
  }

  async submitUrls(urls: string[]): Promise<void> {
    const uncachedUrls = urls.filter(url => !this.cache.get(url));
    logger.info(`Submitting ${uncachedUrls.length} uncached URLs`);
    if (uncachedUrls.length > 0) {
      await this.processBatch(uncachedUrls);
    }
  }

  async submitSingleUrl(url: string): Promise<void> {
    logger.info(`Checking cache for URL: ${url}`);
    if (!this.cache.get(url)) {
      await this.submitUrls([url]);
    } else {
      logger.info(`URL ${url} already submitted recently. Skipping.`);
    }
  }

  private extractUrlsFromUrlset(result: any, modifiedSince?: Date): string[] {
    return result.urlset?.url?.filter((entry: any) => {
      if (!modifiedSince) return true;
      if (!entry.lastmod || !entry.lastmod[0]) return false;
      const lastmod = new Date(entry.lastmod[0]);
      return lastmod >= modifiedSince;
    }).map((entry: any) => entry.loc && entry.loc[0]).filter(Boolean) || [];
  }

  async submitFromSitemap(sitemapUrl: string, modifiedSince?: Date): Promise<void> {
    if (modifiedSince && isNaN(modifiedSince.getTime())) {
      throw new Error('Invalid modifiedSince date');
    }
    await this.processSitemap(sitemapUrl, modifiedSince, new Set());
  }

  private async processSitemap(sitemapUrl: string, modifiedSince: Date | undefined, visited: Set<string>): Promise<void> {
    if (visited.has(sitemapUrl)) {
      logger.warn(`Skipping already visited sitemap: ${sitemapUrl}`);
      return;
    }
    visited.add(sitemapUrl);

    try {
      const response = await axios.get(sitemapUrl);
      const result: any = await parseXml(response.data);

      // Handle sitemap index files
      if (result.sitemapindex) {
        const sitemapUrls = result.sitemapindex.sitemap
          ?.map((entry: any) => entry.loc && entry.loc[0])
          .filter(Boolean) || [];
        logger.info(`Found sitemap index with ${sitemapUrls.length} child sitemaps`);
        for (const childUrl of sitemapUrls) {
          await this.processSitemap(childUrl, modifiedSince, visited);
        }
        return;
      }

      // Handle regular urlset sitemaps
      const urls = this.extractUrlsFromUrlset(result, modifiedSince);

      logger.info(`Found ${urls.length} URLs in sitemap`);
      if (urls.length > 0) {
        await this.submitUrls(urls);
      }
    } catch (error) {
      logger.error('Error processing sitemap:', error);
      throw error;
    }
  }

  async notifyDeleted(urls: string[]): Promise<void> {
    logger.info(`Notifying deletion of ${urls.length} URLs`);
    urls.forEach(url => this.cache.del(url));
    await this.submitUrls(urls);
  }

  getAnalytics(): Analytics {
    return { ...this.analytics };
  }
}

function cliConfig(): Partial<Config> {
  const { cacheTtl, ...opts } = program.opts();
  return cacheTtl === undefined ? opts : { ...opts, cacheTTL: cacheTtl };
}

async function runCli(): Promise<void> {
  const toInt = (value: string) => parseInt(value, 10);

  program
    .version(require('../package.json').version)
    .option('-e, --engine <engine>', 'Search engine domain')
    .option('-k, --key <key>', 'IndexNow API key')
    .option('-H, --host <host>', 'Your website host')
    .option('-p, --key-location <key-location>', 'IndexNow API key location URL')
    .option('-b, --batch-size <size>', 'Batch size for URL submission, default is 100', toInt)
    .option('-r, --rate-limit <delay>', 'Delay between batches in milliseconds, default is 1000', toInt)
    .option('-c, --cache-ttl <ttl>', 'Cache TTL in seconds, default is 86400 (24 hours)', toInt);

  program
    .command('submit <url>')
    .description('Submit a single URL')
    .action(async (url: string) => {
      const submitter = new IndexNowSubmitter(cliConfig());
      await submitter.submitSingleUrl(url);
      console.log('Analytics:', submitter.getAnalytics());
    });

  program
    .command('submit-file <file>')
    .description('Submit URLs from a file, with each url in a single line')
    .action(async (file: string) => {
      const submitter = new IndexNowSubmitter(cliConfig());
      const content = await fs.readFile(file, 'utf-8');
      const urls = content.split('\n').map(url => url.trim()).filter(url => url !== '');
      await submitter.submitUrls(urls);
      console.log('Analytics:', submitter.getAnalytics());
    });

  program
    .command('submit-sitemap <url>')
    .option('-d, --modified-since <date>', 'Only submit URLs modified since this date')
    .description('Submit URLs from a sitemap')
    .action(async (url: string, options: { modifiedSince?: string }) => {
      const submitter = new IndexNowSubmitter(cliConfig());
      const modifiedSince = options.modifiedSince ? new Date(options.modifiedSince) : undefined;
      await submitter.submitFromSitemap(url, modifiedSince);
      console.log('Analytics:', submitter.getAnalytics());
    });

  program
    .command('notify-deleted <url>')
    .description('Notify search engines that a URL has been deleted')
    .action(async (url: string) => {
      const submitter = new IndexNowSubmitter(cliConfig());
      await submitter.notifyDeleted([url]);
      console.log('Analytics:', submitter.getAnalytics());
    });

  program
    .command('notify-deleted-file <file>')
    .description('Notify search engines about deleted URLs from a file, one per line')
    .action(async (file: string) => {
      const submitter = new IndexNowSubmitter(cliConfig());
      const content = await fs.readFile(file, 'utf-8');
      const urls = content.split('\n').map(url => url.trim()).filter(url => url !== '');
      await submitter.notifyDeleted(urls);
      console.log('Analytics:', submitter.getAnalytics());
    });

  await program.parseAsync(process.argv);
}

if (require.main === module) {
  runCli().catch(error => {
    logger.error('CLI execution error:', error);
    process.exit(1);
  });
}


export { IndexNowSubmitter, Config, Analytics };