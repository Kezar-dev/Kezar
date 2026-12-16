import assert from 'node:assert/strict';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';

const require = createRequire(import.meta.url);
const MEDIA_DIR = path.resolve(process.cwd(), 'demo', 'media');

function findBrowserExecutable(): string {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Could not find Chrome or Edge executable on this machine.');
}

async function startFreshDemoDaemon(): Promise<{ uiUrl: string; stop: () => Promise<void> }> {
  const tsxCli = require.resolve('tsx/cli');
  const scriptPath = path.resolve(process.cwd(), 'demo', 'run-scenarios.ts');
  const child: ChildProcess = spawn(process.execPath, [tsxCli, scriptPath, '--', '--keep-alive'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const uiUrl = await new Promise<string>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for demo daemon:\n${logs}`));
    }, 20_000);

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      logs += text;
      const m = /Demo UI live at (http:\/\/[^\s]+)/.exec(logs);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Demo daemon exited early (code ${code}):\n${logs}`));
    });
  });

  const stop = async () => {
    if (child.killed || child.exitCode !== null) return;
    if (process.platform === 'win32' && child.pid) {
      try {
        execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
      } catch {
        child.kill('SIGKILL');
      }
    } else {
      child.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 300));
  };

  return { uiUrl, stop };
}

function attachErrorCollector(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  return errors;
}

async function scrollDetailPane(page: Page, top: number, smooth = false): Promise<void> {
  await page.evaluate(
    ({ y, isSmooth }) => {
      const el = document.querySelector('.detail-pane');
      if (el) {
        el.scrollTo({ top: y, behavior: isSmooth ? 'smooth' : 'auto' });
      }
    },
    { y: top, isSmooth: smooth },
  );
  await page.waitForTimeout(smooth ? 700 : 150);
}

async function captureScreenshots(browser: Browser): Promise<void> {
  const daemon = await startFreshDemoDaemon();
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = attachErrorCollector(page);

    await page.goto(daemon.uiUrl, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Ready to Merge: Bob duplicate charge/i }).click();
    await page.locator('.pr-title', { hasText: /Ready to Merge: Bob duplicate charge/i }).waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(250);
    // 01: Executive Overview Tab (Recommendation + Context & Verified Evidence + Plain-English Action Plan)
    await page.screenshot({ path: path.join(MEDIA_DIR, '01_ready_top.png') });

    // 02: Technical Diff Tab (Postgres + Stripe + Email + HTTP multi-system diff)
    await page.getByRole('tab', { name: /Technical Diff/i }).click();
    await page.locator('.card', { hasText: /2\. Stripe Financial Diff/i }).waitFor();
    await page
      .locator('.card', { hasText: /2\. Stripe Financial Diff/i })
      .evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '02_ready_diffs_lower.png') });

    // 03: Back to Overview -> Verify Live Data OCC clean banner + inline Email editor
    await page.getByRole('tab', { name: /Overview/i }).click();
    await scrollDetailPane(page, 0);
    await page.getByRole('button', { name: /Verify live data/i }).click();
    await page.locator('.banner-ok').waitFor();
    await page.getByRole('button', { name: /Edit email/i }).click();
    await page.locator('.inline-form').waitFor();
    await page
      .locator('.inline-form')
      .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '03_occ_clean_and_email_edit.png') });

    // Polish subject & save inline edit
    const subjectInput = page.locator('.inline-form input.form-input').nth(1);
    await subjectInput.fill('Your $75.00 refund is ready to send');
    await page.getByRole('button', { name: /Save/i }).click();
    await page.locator('.inline-form').waitFor({ state: 'detached' });

    // 04: Merge Confirmation Modal (with SHA-256 Approval-Binding Digest)
    await scrollDetailPane(page, 0);
    await page.getByRole('button', { name: /Approve & Execute/i }).click();
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '04_merge_confirm_modal.png') });

    // 05: Confirm & Commit -> Approved & completed + live execution
    await page.getByRole('button', { name: /Confirm & Commit PR/i }).click();
    await page.locator('.overview-verdict-green').waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(MEDIA_DIR, '05_merged_delivered.png') });

    // 06: OCC Conflict PR (with Rebase on Live State)
    await page.getByRole('button', { name: /Sync Bob subscription & refund \$75/i }).click();
    await page.locator('.banner-conflict').waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '06_occ_conflict.png') });

    // 07: Policy Block PR
    await page.getByRole('button', { name: /Rogue \$1,200 refund request/i }).click();
    await page.locator('.overview-verdict-red').waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '07_blocked_policy.png') });

    // 08: Execution Plan & Tiered DAG Tab
    await page.getByRole('button', { name: /Ready to Merge: Bob duplicate charge/i }).click();
    await page.getByRole('tab', { name: /Execution Plan/i }).click();
    await page.locator('.dag-lanes').waitFor();
    await page.locator('.trace-row', { hasText: /stripe\.stripe_create_refund/i }).click();
    await page.locator('.trace-item .sql-drawer').first().waitFor();
    await page
      .locator('.card', { hasText: /Tiered Commit Order/i })
      .evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(MEDIA_DIR, '08_execution_dag_plan.png') });

    // 09: Governance, Policy & Compliance Audit Export Modal
    await page.getByRole('button', { name: /Audit & Policy/i }).click();
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(MEDIA_DIR, '09_governance_audit_export.png') });
    await page.getByRole('button', { name: /Close/i }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    // Check layout overflow at desktop + mobile viewports
    const desktopOverflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth > window.innerWidth + 2,
      detail:
        (document.querySelector('.detail-pane')?.scrollWidth ?? 0) >
        (document.querySelector('.detail-pane')?.clientWidth ?? 0) + 2,
    }));
    assert.equal(desktopOverflow.doc, false, 'Desktop document horizontal overflow detected');
    assert.equal(desktopOverflow.detail, false, 'Desktop detail-pane horizontal overflow detected');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileDocOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 2,
    );
    assert.equal(mobileDocOverflow, false, 'Mobile 390px horizontal overflow detected');

    assert.deepEqual(errors, [], `Console/page errors detected:\n${errors.join('\n')}`);
    await context.close();
    console.log('PASS Screenshots (01-08) + layout/console QA verified');
  } finally {
    await daemon.stop();
  }
}

async function captureDemoVideo(browser: Browser): Promise<void> {
  const tmpVideoDir = path.join(MEDIA_DIR, 'tmp-video');
  rmSync(tmpVideoDir, { recursive: true, force: true });
  mkdirSync(tmpVideoDir, { recursive: true });

  const daemon = await startFreshDemoDaemon();
  const targetVideoPath = path.join(MEDIA_DIR, 'kezar-demo.webm');

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: tmpVideoDir, size: { width: 1440, height: 900 } },
    });
    const page = await context.newPage();
    const errors = attachErrorCollector(page);

    await page.goto(daemon.uiUrl, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Ready to Merge: Bob duplicate charge/i }).click();
    await page.locator('.pr-title', { hasText: /Ready to Merge: Bob duplicate charge/i }).waitFor();
    await page.waitForTimeout(2400);

    // Beat 2: Switch to Technical Diff & smooth scroll through PG -> Stripe -> Email -> HTTP diff cards
    await page.getByRole('tab', { name: /Technical Diff/i }).click();
    await page.locator('.card', { hasText: /2\. Stripe Financial Diff/i }).waitFor();
    await page
      .locator('.card', { hasText: /2\. Stripe Financial Diff/i })
      .evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    await page.waitForTimeout(1900);
    await page
      .locator('.card', { hasText: /4\. Declarative HTTP/i })
      .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    await page.waitForTimeout(1900);

    // Beat 3: Return to Overview & Verify Live OCC State
    await page.getByRole('tab', { name: /Overview/i }).click();
    await scrollDetailPane(page, 0, true);
    await page.getByRole('button', { name: /Verify live data/i }).click();
    await page.locator('.banner-ok').waitFor();
    await page.waitForTimeout(2000);

    // Beat 4: Inline Email Edit + Save
    await page.getByRole('button', { name: /Edit email/i }).click();
    await page.locator('.inline-form').waitFor();
    const subjectInput = page.locator('.inline-form input.form-input').nth(1);
    await subjectInput.fill('Your $75.00 refund is confirmed');
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: /Save/i }).click();
    await page.locator('.inline-form').waitFor({ state: 'detached' });
    await page.waitForTimeout(1100);

    // Beat 5: Open R3/R4 Merge Confirmation Modal (SHA-256 approval-binding digest)
    await scrollDetailPane(page, 0, true);
    await page.getByRole('button', { name: /Approve & Execute/i }).click();
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(2400);

    // Beat 6: Commit & Watch Approved & Completed
    await page.getByRole('button', { name: /Confirm & Commit PR/i }).click();
    await page.locator('.overview-verdict-green').waitFor();
    await page.waitForTimeout(2300);

    // Beat 7: Execution Plan & Tiered DAG
    await scrollDetailPane(page, 0);
    await page.getByRole('tab', { name: /Execution Plan/i }).click();
    await page.locator('.dag-lanes').waitFor();
    await page.locator('.trace-row', { hasText: /stripe\.stripe_create_refund/i }).click();
    await page
      .locator('.card', { hasText: /Tiered Commit Order/i })
      .evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    await page.waitForTimeout(2800);

    // Beat 8: Live OCC Merge Conflict (back on Overview tab)
    await page.getByRole('button', { name: /Sync Bob subscription & refund \$75/i }).click();
    await page.getByRole('tab', { name: /Overview/i }).click();
    await page.locator('.banner-conflict').waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(3000);

    // Beat 9: Blocked by Policy
    await page.getByRole('button', { name: /Rogue \$1,200 refund request/i }).click();
    await page.locator('.overview-verdict-red').waitFor();
    await scrollDetailPane(page, 0);
    await page.waitForTimeout(2400);

    assert.deepEqual(errors, [], `Console/page errors during video:\n${errors.join('\n')}`);
    const video = page.video();
    await context.close();

    const files = readdirSync(tmpVideoDir).filter((f) => f.endsWith('.webm'));
    assert.ok(files.length > 0, 'Playwright did not emit a .webm file');
    const srcVideo = video ? await video.path() : path.join(tmpVideoDir, files[0]);
    if (existsSync(targetVideoPath)) rmSync(targetVideoPath);
    renameSync(srcVideo, targetVideoPath);
    const bytes = statSync(targetVideoPath).size;
    assert.ok(bytes > 50_000, `Recorded video unexpectedly small (${bytes} bytes)`);
    console.log(`PASS Demo video saved to ${targetVideoPath} (${(bytes / 1024).toFixed(1)} KB)`);
  } finally {
    try {
      rmSync(tmpVideoDir, { recursive: true, force: true });
    } catch {
      // Windows may briefly hold handle on empty temp dir
    }
    await daemon.stop();
  }
}

async function main() {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const screenshotsOnly = process.argv.includes('--screenshots-only');
  const videoOnly = process.argv.includes('--video-only');
  const execPath = findBrowserExecutable();

  const browser = await chromium.launch({
    executablePath: execPath,
    headless: true,
    args: ['--disable-gpu', '--no-sandbox'],
  });

  try {
    if (!videoOnly) {
      await captureScreenshots(browser);
    }
    if (!screenshotsOnly) {
      await captureDemoVideo(browser);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
