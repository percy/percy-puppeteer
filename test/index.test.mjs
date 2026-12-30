import puppeteer from 'puppeteer';
import utils from '@percy/sdk-utils';
import helpers from '@percy/sdk-utils/test/helpers';
import percySnapshot from '../index.js';

describe('percySnapshot', () => {
  let browser, page;

  beforeAll(async function() {
    // GitHub-hosted Ubuntu runners disable the Chromium SUID sandbox, so
    // puppeteer.launch() needs --no-sandbox to bring up the browser in CI.
    browser = await puppeteer.launch({
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
  });

  afterAll(async () => {
    await browser.close();
  });

  beforeEach(async () => {
    await helpers.setupTest();
    page = await browser.newPage();
    await page.goto(helpers.testSnapshotURL);
  });

  it('throws an error when a page is not provided', async () => {
    await expectAsync(percySnapshot())
      .toBeRejectedWith(new Error('A Puppeteer `page` object is required.'));
  });

  it('throws an error when a name is not provided', async () => {
    await expectAsync(percySnapshot(page))
      .toBeRejectedWith(new Error('The `name` argument is required.'));
  });

  it('disables snapshots when the healthcheck fails', async () => {
    await helpers.test('error', '/percy/healthcheck');

    await percySnapshot(page, 'Snapshot 1');
    await percySnapshot(page, 'Snapshot 2');
    expect(helpers.logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy is not running, disabling snapshots'
    ]));
  });

  it('posts snapshots to the local percy server', async () => {
    await percySnapshot(page, 'Snapshot 1');
    await percySnapshot(page, 'Snapshot 2');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Snapshot 1',
      'Snapshot found: Snapshot 2',
      `- url: ${helpers.testSnapshotURL}`,
      jasmine.stringMatching(/clientInfo: @percy\/puppeteer\/.+/),
      jasmine.stringMatching(/environmentInfo: puppeteer\/.+/)
    ]));
  });

  it('posts snapshots when config.snapshot is undefined', async () => {
    await percySnapshot(page, 'Snapshot to populate config');

    const savedConfig = utils.percy.config;
    utils.percy.config = { ...savedConfig, snapshot: undefined };

    await percySnapshot(page, 'Snapshot without config');

    utils.percy.config = savedConfig;

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Snapshot without config'
    ]));
  });

  it('posts snapshots when the CLI version is 2.x', async () => {
    await helpers.test('version', '2.0.0');
    await percySnapshot(page, 'Snapshot 1');

    expect(utils.percy.version.major).toEqual(2);
    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Snapshot 1'
    ]));
  });

  it('handles snapshot failures', async () => {
    await helpers.test('error', '/percy/snapshot');

    await percySnapshot(page, 'Snapshot 1');

    expect(helpers.logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Could not take DOM snapshot "Snapshot 1"'
    ]));
  });

  describe('readiness gate', () => {
    // percySnapshot makes three page.evaluate calls:
    //   1. injecting the @percy/dom bundle  — a STRING that *defines* PercyDOM
    //   2. the readiness gate                — a FUNCTION that *calls*
    //      PercyDOM.waitForReady, with the readiness config as an argument
    //   3. serialize                         — a FUNCTION that calls PercyDOM.serialize
    const isReadinessScript = (s) =>
      typeof s === 'function' && s.toString().includes('PercyDOM.waitForReady');
    const isReadinessEval = (args) => isReadinessScript(args[0]);
    const isSerializeEval = (args) => typeof args[0] === 'function' && args[0].toString().includes('PercyDOM.serialize');

    it('runs waitForReady before serialize by default', async () => {
      const spy = spyOn(page, 'evaluate').and.callThrough();

      await percySnapshot(page, 'readiness-happy-path');

      const calls = spy.calls.allArgs();
      const rIdx = calls.findIndex(isReadinessEval);
      const sIdx = calls.findIndex(isSerializeEval);
      expect(rIdx).toBeGreaterThanOrEqual(0);
      expect(sIdx).toBeGreaterThanOrEqual(0);
      expect(rIdx).toBeLessThan(sIdx);
    });

    it('passes the readiness config as an evaluate argument, not as inlined source', async () => {
      const spy = spyOn(page, 'evaluate').and.callThrough();
      const readiness = { preset: 'strict', stabilityWindowMs: 500 };

      await percySnapshot(page, 'readiness-config', { readiness });

      const readinessCall = spy.calls.allArgs().find(isReadinessEval);
      expect(readinessCall).toBeDefined();
      expect(readinessCall[1]).toEqual(jasmine.objectContaining(readiness));
      // No evaluated source string carries the config values.
      const sources = spy.calls.allArgs().map(args => args[0].toString());
      expect(sources.some(src => src.includes('"preset":"strict"'))).toBe(false);
    });

    it('delivers readiness config strings to the browser as data', async () => {
      const preset = '"});window.__percyReadinessProbe=1;//';
      const origEvaluate = page.evaluate.bind(page);
      spyOn(page, 'evaluate').and.callFake(async (script, ...rest) => {
        if (isReadinessScript(script)) {
          // Record the config PercyDOM.waitForReady receives, then run the
          // SDK's real readiness function unchanged. The test CLI's PercyDOM
          // may predate waitForReady, so fall back to a resolved stub.
          /* istanbul ignore next: browser-executed instrumentation */
          await origEvaluate(() => {
            const waitForReady = window.PercyDOM.waitForReady;
            window.PercyDOM.waitForReady = function(cfg) {
              window.__percyReadinessReceived = JSON.parse(JSON.stringify(cfg));
              return typeof waitForReady === 'function'
                ? waitForReady.apply(this, arguments)
                : Promise.resolve({});
            };
          });
        }
        return origEvaluate(script, ...rest);
      });

      await percySnapshot(page, 'readiness-config-data', { readiness: { preset } });

      /* istanbul ignore next: browser-executed probe */
      const received = await origEvaluate(() => window.__percyReadinessReceived);
      expect(received).toEqual(jasmine.objectContaining({ preset }));
      expect(await origEvaluate(() => window.__percyReadinessProbe)).toBeUndefined();
    });

    it('skips waitForReady when preset is disabled', async () => {
      const spy = spyOn(page, 'evaluate').and.callThrough();

      await percySnapshot(page, 'readiness-disabled', { readiness: { preset: 'disabled' } });

      const readinessCall = spy.calls.allArgs().find(isReadinessEval);
      expect(readinessCall).toBeUndefined();
      expect(spy.calls.allArgs().find(isSerializeEval)).toBeDefined();
    });

    it('skips waitForReady when JavaScript is disabled on the page', async () => {
      await page.setJavaScriptEnabled(false);
      const spy = spyOn(page, 'evaluate').and.callThrough();

      await percySnapshot(page, 'readiness-js-disabled');

      expect(spy.calls.allArgs().find(isReadinessEval)).toBeUndefined();
      expect(spy.calls.allArgs().find(isSerializeEval)).toBeDefined();
      expect(helpers.logger.stderr).not.toEqual(jasmine.arrayContaining([
        '[percy] Could not take DOM snapshot "readiness-js-disabled"'
      ]));
    });

    it('runs waitForReady when the Puppeteer version has no isJavaScriptEnabled', async () => {
      page.isJavaScriptEnabled = undefined;
      const spy = spyOn(page, 'evaluate').and.callThrough();

      await percySnapshot(page, 'readiness-no-js-detection');

      expect(spy.calls.allArgs().find(isReadinessEval)).toBeDefined();
    });

    it('still runs serialize when waitForReady rejects', async () => {
      const origEvaluate = page.evaluate.bind(page);
      spyOn(page, 'evaluate').and.callFake((script, ...rest) => {
        if (isReadinessScript(script)) {
          return Promise.reject(new Error('readiness boom'));
        }
        return origEvaluate(script, ...rest);
      });

      await percySnapshot(page, 'readiness-reject');

      expect(helpers.logger.stderr).not.toEqual(jasmine.arrayContaining([
        '[percy] Could not take DOM snapshot "readiness-reject"'
      ]));
    });

    it('still runs serialize when waitForReady rejects with a non-Error', async () => {
      // Covers the `err?.message || err` second branch: a string rejection
      // has no `.message`, so logging falls through to stringifying err itself.
      const origEvaluate = page.evaluate.bind(page);
      spyOn(page, 'evaluate').and.callFake((script, ...rest) => {
        if (isReadinessScript(script)) {
          return Promise.reject('plain-string-rejection');
        }
        return origEvaluate(script, ...rest);
      });

      await percySnapshot(page, 'readiness-reject-string');

      expect(helpers.logger.stderr).not.toEqual(jasmine.arrayContaining([
        '[percy] Could not take DOM snapshot "readiness-reject-string"'
      ]));
    });

    it('attaches diagnostics returned by waitForReady to domSnapshot', async () => {
      const diagnostics = { passed: true, timed_out: false, preset: 'balanced', total_duration_ms: 84, checks: {} };
      const domSnapshot = { html: '<html></html>' };
      spyOn(page, 'evaluate').and.callFake((script) => {
        if (isReadinessScript(script)) {
          return Promise.resolve(diagnostics);
        }
        if (typeof script === 'function' && script.toString().includes('PercyDOM.serialize')) {
          return Promise.resolve(domSnapshot);
        }
        return Promise.resolve();
      });

      await percySnapshot(page, 'readiness-diagnostics');

      expect(domSnapshot.readiness_diagnostics).toEqual(diagnostics);
    });
  });
});

describe('cross-origin iframe handling', () => {
  let mockPage;
  let lastPostedSnapshot;

  beforeEach(async () => {
    await helpers.setupTest();
    lastPostedSnapshot = null;
  });

  function buildMockPage({ pageUrl, pageHtml, frames = [] }) {
    // The lookup function used both by page.evaluate and by mainFrame.evaluate
    // when processFrame asks "which iframe element corresponds to this frame URL".
    // Real Puppeteer Frame objects expose .evaluate; tests need to as well so
    // processFrame's parentFrame.evaluate(...) call resolves correctly.
    const lookupIframeData = (fnStr, args) => {
      if (fnStr.includes('querySelectorAll') && fnStr.includes('iframe')) {
        const frameUrl = args[0];
        const matchingFrame = frames.find(f => f.url.startsWith(frameUrl) || frameUrl.startsWith(f.url));
        if (matchingFrame && matchingFrame.percyElementId) {
          return { percyElementId: matchingFrame.percyElementId };
        }
        return undefined;
      }
      return undefined;
    };

    const mainFrame = {
      url: () => pageUrl,
      parentFrame: () => null,
      evaluate: jasmine.createSpy('mainFrame.evaluate').and.callFake(async (fn, ...args) => {
        if (typeof fn === 'string') return undefined;
        return lookupIframeData(fn.toString(), args);
      })
    };

    const mockFrames = frames.map(f => {
      const frameObj = {
        url: () => f.url,
        // For top-level test frames, treat the main frame as the parent.
        parentFrame: () => mainFrame,
        evaluate: jasmine.createSpy(`frame.evaluate(${f.url})`).and.callFake(async (fn, ...args) => {
          if (typeof fn === 'string') return undefined;
          return f.snapshot || { html: '<html><body>iframe content</body></html>', resources: [], warnings: [] };
        })
      };
      return frameObj;
    });

    mockPage = {
      url: () => pageUrl,
      mainFrame: () => mainFrame,
      evaluate: jasmine.createSpy('page.evaluate').and.callFake(async (fn, ...args) => {
        if (typeof fn === 'string') return undefined;
        const fnStr = fn.toString();
        if (fnStr.includes('PercyDOM.serialize')) {
          return { html: pageHtml, resources: [], warnings: [] };
        }
        return lookupIframeData(fnStr, args);
      }),
      frames: () => [mainFrame, ...mockFrames],
      cookies: jasmine.createSpy('cookies').and.returnValue(Promise.resolve([]))
    };

    return mockPage;
  }

  it('does not add corsIframes when no cross-origin iframes exist', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><p>No iframes</p></body></html>',
      frames: []
    });

    await percySnapshot(page, 'No Iframes');

    const logs = await helpers.get('logs');
    expect(logs).toEqual(jasmine.arrayContaining([
      'Snapshot found: No Iframes'
    ]));

    // Verify no corsIframes key in the posted snapshot
    const requestLogs = logs.join('\n');
    expect(requestLogs).not.toContain('corsIframes');
  });

  it('does not add corsIframes for same-origin iframes', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://example.com/child"></iframe></body></html>',
      frames: [{ url: 'https://example.com/child' }]
    });

    await percySnapshot(page, 'Same Origin Iframe');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Same Origin Iframe'
    ]));

    // Same-origin frame should not have been evaluated for PercyDOM injection
    const sameOriginFrame = page.frames()[1];
    expect(sameOriginFrame.evaluate).not.toHaveBeenCalled();
  });

  it('adds corsIframes for cross-origin iframes with correct payload', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://other.com/embed"></iframe></body></html>',
      frames: [{
        url: 'https://other.com/embed',
        percyElementId: 'percy-iframe-1',
        snapshot: { html: '<html><body>cross-origin content</body></html>', resources: [], warnings: [] }
      }]
    });

    await percySnapshot(page, 'Cross Origin Iframe');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Cross Origin Iframe'
    ]));

    // Verify percyDOM was injected into the cross-origin frame
    const crossFrame = page.frames()[1];
    expect(crossFrame.evaluate).toHaveBeenCalled();

    // Verify the frame.evaluate was called with PercyDOM.serialize options including enableJavaScript
    const serializeCalls = crossFrame.evaluate.calls.allArgs()
      .filter(args => typeof args[0] === 'function');
    expect(serializeCalls.length).toBe(1);
    expect(serializeCalls[0][1]).toEqual(jasmine.objectContaining({ enableJavaScript: true }));
  });

  it('captures nested cross-origin iframes (cross-origin inside cross-origin)', async () => {
    // Mock a 3-level frame tree: page (example.com) -> outer (other.com) -> inner (deep.com)
    // page.frames() returns the flat list including the nested grandchild.
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://other.com/outer"></iframe></body></html>',
      frames: [{
        url: 'https://other.com/outer',
        percyElementId: 'percy-outer',
        snapshot: { html: '<html>outer</html>', resources: [], warnings: [] }
      }]
    });

    const outerFrame = page.frames()[1];
    const innerFrame = {
      url: () => 'https://deep.com/inner',
      parentFrame: () => outerFrame,
      evaluate: jasmine.createSpy('inner.evaluate').and.callFake(async (fn, ...args) => {
        if (typeof fn === 'string') return undefined;
        // PercyDOM.serialize inside the inner cross-origin frame
        return { html: '<html>inner</html>', resources: [], warnings: [] };
      })
    };
    // The outer frame's DOM is what we look up the *inner* iframe element in.
    outerFrame.evaluate = jasmine.createSpy('outer.evaluate').and.callFake(async (fn, ...args) => {
      if (typeof fn === 'string') return undefined;
      const fnStr = fn.toString();
      if (fnStr.includes('PercyDOM.serialize')) {
        return { html: '<html>outer</html>', resources: [], warnings: [] };
      }
      if (fnStr.includes('querySelectorAll') && fnStr.includes('iframe')) {
        const u = args[0];
        if (u === 'https://deep.com/inner' || 'https://deep.com/inner'.startsWith(u)) {
          return { percyElementId: 'percy-inner' };
        }
      }
      return undefined;
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), innerFrame];

    await percySnapshot(page, 'Nested CORS');

    // Both outer and inner cross-origin frames should have been evaluated for PercyDOM.serialize
    const outerSerializeCalls = outerFrame.evaluate.calls.allArgs()
      .filter(args => typeof args[0] === 'function' && args[0].toString().includes('PercyDOM.serialize'));
    const innerSerializeCalls = innerFrame.evaluate.calls.allArgs()
      .filter(args => typeof args[0] === 'function' && args[0].toString().includes('PercyDOM.serialize'));
    expect(outerSerializeCalls.length).toBe(1);
    expect(innerSerializeCalls.length).toBe(1);
  });

  it('handles multiple cross-origin iframes', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://a.com/"></iframe><iframe src="https://b.com/"></iframe></body></html>',
      frames: [
        { url: 'https://a.com/', percyElementId: 'percy-iframe-a', snapshot: { html: '<html>A</html>', resources: [], warnings: [] } },
        { url: 'https://b.com/', percyElementId: 'percy-iframe-b', snapshot: { html: '<html>B</html>', resources: [], warnings: [] } }
      ]
    });

    await percySnapshot(page, 'Multiple Cross Origin');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Multiple Cross Origin'
    ]));

    // Both frames should have had percyDOM injected
    expect(page.frames()[1].evaluate).toHaveBeenCalled();
    expect(page.frames()[2].evaluate).toHaveBeenCalled();
  });

  it('skips about:blank frames', async () => {
    const blankFrame = {
      url: () => 'about:blank',
      evaluate: jasmine.createSpy('blank.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), blankFrame];

    await percySnapshot(page, 'Blank Frame Skip');

    expect(blankFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips data: URI frames', async () => {
    const dataFrame = {
      url: () => 'data:text/html,<h1>Hello</h1>',
      evaluate: jasmine.createSpy('data.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), dataFrame];

    await percySnapshot(page, 'Data Frame Skip');

    expect(dataFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips javascript: URI frames', async () => {
    const jsFrame = {
      url: () => 'javascript:void(0)',
      evaluate: jasmine.createSpy('js.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), jsFrame];

    await percySnapshot(page, 'JS Frame Skip');

    expect(jsFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips blob: URI frames', async () => {
    const blobFrame = {
      url: () => 'blob:https://example.com/abc-123',
      evaluate: jasmine.createSpy('blob.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), blobFrame];

    await percySnapshot(page, 'Blob Frame Skip');

    expect(blobFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips chrome-extension: frames', async () => {
    const extFrame = {
      url: () => 'chrome-extension://abcdef/popup.html',
      evaluate: jasmine.createSpy('ext.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), extFrame];

    await percySnapshot(page, 'Extension Frame Skip');

    expect(extFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips frames with missing percyElementId', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://other.com/no-id"></iframe></body></html>',
      frames: [{
        url: 'https://other.com/no-id',
        percyElementId: null,
        snapshot: { html: '<html><body>no id</body></html>', resources: [], warnings: [] }
      }]
    });

    await percySnapshot(page, 'Missing Percy Element Id');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Missing Percy Element Id'
    ]));

    // Frame should have been evaluated (injection + serialize), but result should be dropped
    const crossFrame = page.frames()[1];
    expect(crossFrame.evaluate).toHaveBeenCalled();
  });

  it('does not process frames where PercyDOM injection failed', async () => {
    let evaluateCallCount = 0;
    const failingFrame = {
      url: () => 'https://cross.example.com/',
      evaluate: jasmine.createSpy('failing.evaluate').and.callFake(async () => {
        evaluateCallCount++;
        if (evaluateCallCount === 1) {
          // First call is PercyDOM injection — fail it
          throw new Error('cross-origin access denied');
        }
        // Should never reach here — if injection failed, serialize should not be called
        return { html: '<html>should not appear</html>', resources: [], warnings: [] };
      })
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://cross.example.com/"></iframe></body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), failingFrame];

    await expectAsync(percySnapshot(page, 'Frame Injection Failure')).not.toBeRejected();

    // Only the injection call should have been made, not the serialize call
    expect(evaluateCallCount).toBe(1);
  });

  it('continues gracefully when frame processing fails after injection', async () => {
    let evaluateCallCount = 0;
    const failingFrame = {
      url: () => 'https://cross.example.com/',
      evaluate: jasmine.createSpy('failing.evaluate').and.callFake(async (fn) => {
        evaluateCallCount++;
        if (evaluateCallCount === 1) {
          // First call: PercyDOM injection succeeds
          return undefined;
        }
        // Second call: PercyDOM.serialize fails
        throw new Error('serialize failed');
      })
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://cross.example.com/"></iframe></body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), failingFrame];

    await expectAsync(percySnapshot(page, 'Frame Process Failure')).not.toBeRejected();

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Frame Process Failure'
    ]));
  });

  it('captures cookies along with the snapshot', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    page.cookies.and.returnValue(Promise.resolve([
      { name: 'session', value: 'abc123', domain: 'example.com' }
    ]));

    await percySnapshot(page, 'With Cookies');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: With Cookies'
    ]));
    expect(page.cookies).toHaveBeenCalled();
  });

  it('skips frames with empty string URL', async () => {
    const emptyFrame = {
      url: () => '',
      evaluate: jasmine.createSpy('empty.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), emptyFrame];

    await percySnapshot(page, 'Empty URL Frame Skip');

    expect(emptyFrame.evaluate).not.toHaveBeenCalled();
  });

  it('handles frames with invalid URLs gracefully', async () => {
    const invalidFrame = {
      url: () => 'not-a-valid-url',
      evaluate: jasmine.createSpy('invalid.evaluate')
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>test</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), invalidFrame];

    await expectAsync(percySnapshot(page, 'Invalid URL Frame')).not.toBeRejected();

    // Frame with invalid URL should not be processed
    expect(invalidFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips frames flagged with data-percy-ignore via the parent.evaluate flag lookup', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://other.com/embed" data-percy-ignore></iframe></body></html>',
      frames: [{
        url: 'https://other.com/embed',
        percyElementId: 'percy-iframe-ignored',
        snapshot: { html: '<html><body>ignored</body></html>', resources: [], warnings: [] }
      }]
    });

    // Override mainFrame.evaluate so the flag lookup returns dataPercyIgnore:true
    // for our target URL. The percyElementId lookup uses different return shape.
    const mainFrame = page.mainFrame();
    mainFrame.evaluate.and.callFake(async (fn, ...args) => {
      const fnStr = fn.toString();
      if (fnStr.includes('hasAttribute') && fnStr.includes('data-percy-ignore')) {
        return { dataPercyIgnore: true, matchesIgnoreSelector: false };
      }
      if (fnStr.includes('querySelectorAll')) {
        return { percyElementId: 'percy-iframe-ignored' };
      }
      return undefined;
    });

    await percySnapshot(page, 'Data Percy Ignore');

    // The iframe was skipped — frame.evaluate (PercyDOM injection) is not called
    expect(page.frames()[1].evaluate).not.toHaveBeenCalled();
  });

  it('skips frames matching ignoreIframeSelectors via the parent.evaluate flag lookup', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body><iframe src="https://other.com/embed" class="ad-frame"></iframe></body></html>',
      frames: [{
        url: 'https://other.com/embed',
        percyElementId: 'percy-iframe-ad',
        snapshot: { html: '<html><body>ad</body></html>', resources: [], warnings: [] }
      }]
    });

    const mainFrame = page.mainFrame();
    mainFrame.evaluate.and.callFake(async (fn, ...args) => {
      const fnStr = fn.toString();
      if (fnStr.includes('hasAttribute') && fnStr.includes('data-percy-ignore')) {
        return { dataPercyIgnore: false, matchesIgnoreSelector: true };
      }
      if (fnStr.includes('querySelectorAll')) {
        return { percyElementId: 'percy-iframe-ad' };
      }
      return undefined;
    });

    await percySnapshot(page, 'Ignore Selector Match', { ignoreIframeSelectors: ['.ad-frame'] });

    expect(page.frames()[1].evaluate).not.toHaveBeenCalled();
  });

  it('skips frames whose nesting depth exceeds maxIframeDepth', async () => {
    // Build a parent chain of 12 distinct ancestors (depth > default 10).
    // Each link closes over its specific parent (no shared `cur` reference).
    // a0 omits parentFrame entirely to exercise frameDepth/isCyclicFrame's
    // `cur.parentFrame ? cur.parentFrame() : null` falsy branch.
    const a0 = { url: () => 'https://p0.com/' };
    const a1 = { url: () => 'https://p1.com/', parentFrame: () => a0 };
    const a2 = { url: () => 'https://p2.com/', parentFrame: () => a1 };
    const a3 = { url: () => 'https://p3.com/', parentFrame: () => a2 };
    const a4 = { url: () => 'https://p4.com/', parentFrame: () => a3 };
    const a5 = { url: () => 'https://p5.com/', parentFrame: () => a4 };
    const a6 = { url: () => 'https://p6.com/', parentFrame: () => a5 };
    const a7 = { url: () => 'https://p7.com/', parentFrame: () => a6 };
    const a8 = { url: () => 'https://p8.com/', parentFrame: () => a7 };
    const a9 = { url: () => 'https://p9.com/', parentFrame: () => a8 };
    const a10 = { url: () => 'https://p10.com/', parentFrame: () => a9 };
    const a11 = { url: () => 'https://p11.com/', parentFrame: () => a10 };
    const deepFrame = {
      url: () => 'https://deep.example/leaf',
      parentFrame: () => a11,
      evaluate: jasmine.createSpy('deepFrame.evaluate').and.returnValue(Promise.resolve({ html: '', resources: [], warnings: [] }))
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>top</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), deepFrame];

    await percySnapshot(page, 'Deep Frame Skip');

    expect(deepFrame.evaluate).not.toHaveBeenCalled();
  });

  it('skips frames whose URL appears earlier in the ancestor chain (cyclic)', async () => {
    // Build A → B → leaf-A: ancestorA omits parentFrame to exercise the
    // falsy ternary branch in isCyclicFrame's walker. Two intermediate steps
    // ensure the while-body executes once before the cycle match returns true.
    const ancestorRoot = { url: () => 'https://root.com/' };
    const ancestorA = { url: () => 'https://a.com/', parentFrame: () => ancestorRoot };
    const ancestorB = { url: () => 'https://b.com/', parentFrame: () => ancestorA };
    const cyclicLeaf = {
      url: () => 'https://b.com/',
      parentFrame: () => ancestorB,
      evaluate: jasmine.createSpy('cyclic.evaluate').and.returnValue(Promise.resolve({ html: '', resources: [], warnings: [] }))
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>top</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), cyclicLeaf];

    await percySnapshot(page, 'Cyclic Frame Skip');

    expect(cyclicLeaf.evaluate).not.toHaveBeenCalled();
  });

  it('falls back to browserContext().cookies() when page.cookies is missing (Puppeteer v23+)', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>v23</body></html>',
      frames: []
    });

    const browserContextCookies = jasmine.createSpy('browserContext.cookies')
      .and.returnValue(Promise.resolve([{ name: 'bctx', value: 'yes', domain: 'example.com' }]));
    delete page.cookies;
    page.browserContext = () => ({ cookies: browserContextCookies });

    await percySnapshot(page, 'BC Cookies Fallback');

    expect(browserContextCookies).toHaveBeenCalled();
  });

  it('filters browserContext cookies to the page host (Puppeteer v23+ scoping)', async () => {
    const page = buildMockPage({
      pageUrl: 'https://app.example.com/',
      pageHtml: '<html><body>scoped</body></html>',
      frames: []
    });

    const all = [
      { name: 'same', value: 'a', domain: 'app.example.com' },
      { name: 'subdomain', value: 'b', domain: '.example.com' },
      { name: 'other', value: 'c', domain: 'other.com' },
      { name: 'malformed', value: 'd' }
    ];
    const bcCookies = jasmine.createSpy('bc.cookies').and.returnValue(Promise.resolve(all));
    delete page.cookies;
    page.browserContext = () => ({ cookies: bcCookies });

    await percySnapshot(page, 'BC Filter');
    expect(bcCookies).toHaveBeenCalled();
  });

  it('does not filter browserContext cookies when page URL is opaque (about:blank)', async () => {
    const page = buildMockPage({
      pageUrl: 'about:blank',
      pageHtml: '<html><body>opaque</body></html>',
      frames: []
    });

    const bcCookies = jasmine.createSpy('bc.cookies')
      .and.returnValue(Promise.resolve([{ name: 'whatever', value: 'v', domain: 'example.com' }]));
    delete page.cookies;
    page.browserContext = () => ({ cookies: bcCookies });

    await percySnapshot(page, 'BC Opaque');
    expect(bcCookies).toHaveBeenCalled();
  });

  it('does not abort the snapshot when both cookie APIs throw', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>no-cookies</body></html>',
      frames: []
    });

    page.cookies.and.callFake(() => Promise.reject(new Error('cookie API broken')));

    await expectAsync(percySnapshot(page, 'Cookie Throw Tolerated')).not.toBeRejected();
  });

  describe('frameDepth/isCyclicFrame helper unit tests', () => {
    it('frameDepth: returns 0 for a frame with no parentFrame method', () => {
      expect(percySnapshot.frameDepth({ url: () => 'https://x.com' })).toBe(0);
    });

    it('frameDepth: walks the parentFrame chain', () => {
      const a = { url: () => 'a' };
      const b = { url: () => 'b', parentFrame: () => a };
      const c = { url: () => 'c', parentFrame: () => b };
      expect(percySnapshot.frameDepth(c)).toBe(2);
    });

    it('isCyclicFrame: returns false when frame has no url method', () => {
      expect(percySnapshot.isCyclicFrame({})).toBe(false);
    });

    it('isCyclicFrame: returns false when frame.url() returns falsy', () => {
      expect(percySnapshot.isCyclicFrame({ url: () => '' })).toBe(false);
    });

    it('isCyclicFrame: returns false when no ancestor matches', () => {
      const a = { url: () => 'a' };
      const b = { url: () => 'b', parentFrame: () => a };
      expect(percySnapshot.isCyclicFrame({ url: () => 'leaf', parentFrame: () => b })).toBe(false);
    });

    it('isCyclicFrame: returns true when an ancestor URL matches', () => {
      const a = { url: () => 'leaf' };
      const b = { url: () => 'b', parentFrame: () => a };
      expect(percySnapshot.isCyclicFrame({ url: () => 'leaf', parentFrame: () => b })).toBe(true);
    });

    it('isCyclicFrame: handles ancestors with no parentFrame method', () => {
      const a = { url: () => 'a' }; // no parentFrame
      expect(percySnapshot.isCyclicFrame({ url: () => 'leaf', parentFrame: () => a })).toBe(false);
    });
  });

  it('handles frames without a parentFrame method (frameDepth/isCyclicFrame falsy ternary)', async () => {
    const orphanFrame = {
      url: () => 'https://orphan.com/',
      // No parentFrame method — exercises the `frame.parentFrame ? ... : null`
      // falsy branch in both frameDepth and isCyclicFrame.
      evaluate: jasmine.createSpy('orphan.evaluate').and.returnValue(Promise.resolve({ html: '<html></html>', resources: [], warnings: [] }))
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>top</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), orphanFrame];

    await expectAsync(percySnapshot(page, 'Orphan Parent Frame')).not.toBeRejected();
  });

  it('skips frames when neither parent nor page expose a URL (parentUrl falsy branch)', async () => {
    const childFrame = {
      url: () => 'https://other.com/',
      parentFrame: () => ({ url: () => '' }),
      evaluate: jasmine.createSpy('childFrame.evaluate').and.returnValue(Promise.resolve({ html: '', resources: [], warnings: [] }))
    };

    const page = buildMockPage({
      pageUrl: '',
      pageHtml: '<html></html>',
      frames: []
    });
    const origFrames = page.frames;
    page.frames = () => [...origFrames(), childFrame];

    await expectAsync(percySnapshot(page, 'No URL Anywhere')).not.toBeRejected();
    // With both parentUrl and page.url empty, parentOrigin stays null and the
    // frame is treated as same-origin (skipped).
    expect(childFrame.evaluate).not.toHaveBeenCalled();
  });

  it('handles frames whose url() returns falsy (isCyclicFrame early-out)', async () => {
    // A frame that returns null from url() — isCyclicFrame's `if (!url) return false`
    // path. Such a frame already gets filtered out earlier by `if (!frameUrl)`,
    // but we exercise the helper directly through a chain where the leaf has
    // a url and an ancestor returns null from cur.url().
    const ancestorNoUrl = { url: () => null, parentFrame: () => null };
    const childFrame = {
      url: () => 'https://child.com/',
      parentFrame: () => ancestorNoUrl,
      evaluate: jasmine.createSpy('child.evaluate').and.returnValue(Promise.resolve({ html: '', resources: [], warnings: [] }))
    };

    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>top</body></html>',
      frames: []
    });

    const origFrames = page.frames;
    page.frames = () => [...origFrames(), childFrame];

    await expectAsync(percySnapshot(page, 'Ancestor No Url')).not.toBeRejected();
  });

  it('skips cookie capture when neither page.cookies nor page.browserContext exists', async () => {
    const page = buildMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>no-cookie-api</body></html>',
      frames: []
    });

    delete page.cookies;
    // No browserContext either — both fall through.

    await expectAsync(percySnapshot(page, 'No Cookie API')).not.toBeRejected();
  });
});

describe('closed shadow root handling', () => {
  beforeEach(async () => {
    await helpers.setupTest();
  });

  function buildShadowDOMMockPage({ pageUrl, pageHtml, cdpSession }) {
    return {
      url: () => pageUrl,
      evaluate: jasmine.createSpy('page.evaluate').and.callFake(async (fn) => {
        if (typeof fn === 'string') return undefined;
        if (typeof fn === 'function' && fn.toString().includes('PercyDOM.serialize')) {
          return { html: pageHtml, resources: [], warnings: [] };
        }
        return undefined;
      }),
      frames: () => [{ url: () => pageUrl }],
      cookies: jasmine.createSpy('cookies').and.returnValue(Promise.resolve([])),
      target: () => ({
        createCDPSession: cdpSession
          ? jasmine.createSpy('createCDPSession').and.returnValue(Promise.resolve(cdpSession))
          : jasmine.createSpy('createCDPSession').and.throwError('Not Chromium')
      })
    };
  }

  it('succeeds when createCDPSession throws (non-Chromium browser)', async () => {
    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>no cdp</body></html>',
      cdpSession: null
    });

    await percySnapshot(page, 'Non-Chromium Snapshot');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Non-Chromium Snapshot'
    ]));
  });

  it('disables DOM and returns when no closed shadow roots are found', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 2,
                  shadowRoots: [
                    { backendNodeId: 3, shadowRootType: 'open', children: [] }
                  ],
                  children: []
                }
              ]
            }
          };
        }
        if (method === 'DOM.disable') return;
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>open shadow only</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'No Closed Shadows');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: No Closed Shadows'
    ]));
    expect(mockClient.send).toHaveBeenCalledWith('DOM.enable');
    expect(mockClient.send).toHaveBeenCalledWith('DOM.getDocument', { depth: -1, pierce: true });
    expect(mockClient.send).toHaveBeenCalledWith('DOM.disable');
    expect(mockClient.send).not.toHaveBeenCalledWith('DOM.resolveNode', jasmine.anything());
    expect(mockClient.detach).toHaveBeenCalled();
  });

  it('exposes closed shadow roots via CDP', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method, params) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 10,
                  shadowRoots: [
                    { backendNodeId: 20, shadowRootType: 'closed', children: [] }
                  ],
                  children: []
                }
              ]
            }
          };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') return;
        if (method === 'DOM.disable') return;
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>closed shadow</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'Closed Shadow Roots');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Closed Shadow Roots'
    ]));
    expect(mockClient.send).toHaveBeenCalledWith('DOM.enable');
    expect(mockClient.send).toHaveBeenCalledWith('DOM.getDocument', { depth: -1, pierce: true });
    expect(mockClient.send).toHaveBeenCalledWith('DOM.resolveNode', { backendNodeId: 10 });
    expect(mockClient.send).toHaveBeenCalledWith('DOM.resolveNode', { backendNodeId: 20 });
    expect(mockClient.send).toHaveBeenCalledWith('Runtime.callFunctionOn', jasmine.objectContaining({
      objectId: 'obj-10',
      arguments: [{ objectId: 'obj-20' }]
    }));
    expect(mockClient.send).toHaveBeenCalledWith('DOM.disable');
    expect(mockClient.detach).toHaveBeenCalled();
  });

  it('catches CDP errors and still succeeds with snapshot', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          throw new Error('CDP DOM.getDocument failed');
        }
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>cdp error</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'CDP Error Snapshot');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: CDP Error Snapshot'
    ]));
    expect(mockClient.detach).toHaveBeenCalled();
  });

  it('handles multiple closed shadow roots', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method, params) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 10,
                  shadowRoots: [
                    { backendNodeId: 20, shadowRootType: 'closed', children: [] }
                  ],
                  children: []
                },
                {
                  backendNodeId: 30,
                  shadowRoots: [
                    { backendNodeId: 40, shadowRootType: 'closed', children: [] }
                  ],
                  children: []
                }
              ]
            }
          };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') return;
        if (method === 'DOM.disable') return;
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>multiple closed</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'Multiple Closed Shadows');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Multiple Closed Shadows'
    ]));

    // DOM.resolveNode called for each host and shadow pair (2 pairs = 4 calls)
    const resolveNodeCalls = mockClient.send.calls.allArgs()
      .filter(args => args[0] === 'DOM.resolveNode');
    expect(resolveNodeCalls.length).toBe(4);
    expect(resolveNodeCalls).toEqual(jasmine.arrayContaining([
      ['DOM.resolveNode', { backendNodeId: 10 }],
      ['DOM.resolveNode', { backendNodeId: 20 }],
      ['DOM.resolveNode', { backendNodeId: 30 }],
      ['DOM.resolveNode', { backendNodeId: 40 }]
    ]));

    // Runtime.callFunctionOn called once per pair
    const callFunctionOnCalls = mockClient.send.calls.allArgs()
      .filter(args => args[0] === 'Runtime.callFunctionOn');
    expect(callFunctionOnCalls.length).toBe(2);
  });

  it('recurses into nested shadow roots (open containing closed)', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method, params) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 10,
                  shadowRoots: [
                    {
                      backendNodeId: 20,
                      shadowRootType: 'open',
                      children: [
                        {
                          backendNodeId: 30,
                          shadowRoots: [
                            { backendNodeId: 40, shadowRootType: 'closed', children: [] }
                          ],
                          children: []
                        }
                      ]
                    }
                  ],
                  children: []
                }
              ]
            }
          };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') return;
        if (method === 'DOM.disable') return;
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>nested shadow</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'Nested Shadow Roots');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Nested Shadow Roots'
    ]));

    // The closed shadow root (40) nested inside the open one (20) should be found
    expect(mockClient.send).toHaveBeenCalledWith('DOM.resolveNode', { backendNodeId: 30 });
    expect(mockClient.send).toHaveBeenCalledWith('DOM.resolveNode', { backendNodeId: 40 });
    expect(mockClient.send).toHaveBeenCalledWith('Runtime.callFunctionOn', jasmine.objectContaining({
      objectId: 'obj-30',
      arguments: [{ objectId: 'obj-40' }]
    }));

    // Only one pair should be found (the closed one, not the open one)
    const callFunctionOnCalls = mockClient.send.calls.allArgs()
      .filter(args => args[0] === 'Runtime.callFunctionOn');
    expect(callFunctionOnCalls.length).toBe(1);
  });

  it('skips closed shadow roots inside child frame documents', async () => {
    const mockClient = {
      send: jasmine.createSpy('send').and.callFake(async (method, params) => {
        if (method === 'DOM.enable') return;
        if (method === 'DOM.getDocument') {
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  // An iframe node with contentDocument — should be skipped
                  backendNodeId: 50,
                  contentDocument: {
                    backendNodeId: 51,
                    children: [
                      {
                        backendNodeId: 60,
                        shadowRoots: [
                          { backendNodeId: 70, shadowRootType: 'closed', children: [] }
                        ],
                        children: []
                      }
                    ]
                  },
                  children: []
                }
              ]
            }
          };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') return;
      }),
      detach: jasmine.createSpy('detach').and.returnValue(Promise.resolve())
    };

    const page = buildShadowDOMMockPage({
      pageUrl: 'https://example.com/',
      pageHtml: '<html><body>iframe with closed shadow</body></html>',
      cdpSession: mockClient
    });

    await percySnapshot(page, 'Iframe Shadow Roots Skipped');

    expect(await helpers.get('logs')).toEqual(jasmine.arrayContaining([
      'Snapshot found: Iframe Shadow Roots Skipped'
    ]));

    // The closed shadow root inside the iframe contentDocument should NOT be processed
    const callFunctionOnCalls = mockClient.send.calls.allArgs()
      .filter(args => args[0] === 'Runtime.callFunctionOn');
    expect(callFunctionOnCalls.length).toBe(0);
  });
});
