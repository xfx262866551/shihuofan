"""Run after build with Python Playwright and Edge installed. All APIs are simulated."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import os
import subprocess
import tempfile
import socket

root = Path(__file__).resolve().parents[1]


def transitions(browser, origin, width, height, mode):
    page = browser.new_page(viewport=dict(width=width, height=height),
                            reduced_motion='reduce' if mode == 'reduce' else 'no-preference')
    page.set_default_timeout(5000)
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    page.add_init_script(path=root / 'scripts/smoke-fixtures.js')
    page.route('**/api/**', lambda r: r.fulfill(path=root / 'src/web/assets/sail-empty.webp')
               if r.request.url.endswith('/source-image') else r.abort())
    if mode == 'fallback':
        page.add_init_script('document.startViewTransition = undefined')
    page.add_init_script("""
        window.moves = [];
        window.overflow = 0;
        addEventListener('animationstart', e => {
          moves.push([e.animationName, e.pseudoElement]);
          const html = document.documentElement;
          window.overflow = Math.max(overflow, html.scrollWidth - html.clientWidth);
        });
    """)
    ev, wait = page.evaluate, page.wait_for_function

    def check(action, selector, name, pseudo='', focus=None):
        ev('moves.length = 0')
        action()
        page.locator(selector).first.wait_for()
        wait('!document.documentElement.dataset.motion')
        ev('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
        moves = ev('moves')
        if mode == 'reduce':
            assert not moves, (selector, moves)
        elif mode == 'native':
            assert [name, pseudo] in moves, (selector, moves)
        elif not pseudo.startswith('::view-transition-old'):
            assert [name, ''] in moves, (selector, moves)
        if focus:
            assert ev('s => document.activeElement.matches(s)', focus), (focus, ev('document.activeElement.outerHTML.slice(0,150)'))
        assert ev('!overflow && document.documentElement.scrollWidth === innerWidth'), selector
        assert not errors, errors

    try:
        page.goto(origin + '/#/products')
        page.fill('[name=username]', '买手')
        page.fill('[name=password]', '模拟登录测试账号')
        product = '.detail-link[data-id="1"]'
        check(lambda: page.press('[name=password]', 'Enter'), product, 'workspaceIn',
              '::view-transition-new(root)', '#main')
        drawer = 'sheetUp' if width <= 540 else 'drawerIn'
        check(lambda: page.press(product, 'Enter'), '.drawer .stale-badge', drawer,
              '::view-transition-new(detail)', '.drawer [data-action=close-drawer]')
        check(lambda: page.press('.grid-preview', 'Enter'), '.grid-viewer', 'modalIn',
              '::view-transition-new(dialog)', '.grid-viewer [data-action=close-modal]')
        check(lambda: page.keyboard.press('Escape'), '.drawer-layer:not([inert])', 'modalIn',
              '::view-transition-old(dialog)', '.grid-preview')
        reject = '[data-action=review-mode][data-mode=reject]'
        check(lambda: page.press(reject, 'Enter'), '.review-layer', 'modalIn',
              '::view-transition-new(dialog)', '[data-input=reviewer]')
        check(lambda: page.keyboard.press('Escape'), '.drawer-layer:not([inert])', 'modalIn',
              '::view-transition-old(dialog)', reject)
        check(lambda: page.keyboard.press('Escape'), '.app-shell:not([inert])', drawer,
              '::view-transition-old(detail)', product)
        glossary = '[data-action=open-glossary]'
        check(lambda: page.press(glossary + ':visible', 'Enter'), '.modal', 'modalIn',
              '::view-transition-new(dialog)', '.modal [data-action=close-modal]')
        check(lambda: page.keyboard.press('Escape'), '.app-shell:not([inert])', 'modalIn',
              '::view-transition-old(dialog)', glossary)
        link = ('.side-link' if width >= 1024 else '.bottom-link') + '[data-page=exports]'
        route = 'workspaceIn' if mode == 'fallback' else 'fadeIn'
        check(lambda: page.press(link, 'Enter'), '.page[data-page=exports] .empty-art', route,
              '::view-transition-new(root)', link)
        assert ev("async () => {await document.querySelector('.empty-art').decode(); return true}")
        check(lambda: ev("location.hash='#/products'"), product, route, '::view-transition-new(root)')
        ev("""() => {
          for (const page of ['monitor', 'exports', 'products'])
            document.querySelector('.side-link[data-page=' + page + ']').click();
        }""")
        wait("!document.documentElement.dataset.motion && document.querySelector('.page[data-page=products] .detail-link')")
        assert not errors and not ev('fixture.unexpected'), (errors, ev('fixture.unexpected'))
        print(width, mode, 'login, drawer, review, glossary, nav, hash, rapid switching, focus, overflow 0', flush=True)
    except Exception:
        print(width, mode, errors, ev('moves'), flush=True)
        raise
    finally:
        page.close()


def smoke(browser, origin, width, height, out):
    page = browser.new_page(viewport=dict(width=width, height=height), reduced_motion='reduce')
    page.set_default_timeout(4000)
    errors, downloads, checks = [], [], []
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('download', lambda dl: downloads.append(dl.suggested_filename))
    page.add_init_script(path=root / 'scripts/smoke-fixtures.js')
    page.route('**/api/**', lambda r: r.fulfill(path=root / 'src/web/assets/studio-empty-desk.webp')
               if r.request.url.endswith('/source-image') else r.abort())
    ev, wait = page.evaluate, page.wait_for_function
    loc = page.locator

    def check(name):
        overflow = ev("""() => Math.max(...[document.documentElement, ...document.querySelectorAll(
           '.drawer-scroll, .drawer, .page, .modal, .auth-panel, .suite, .suite .media-slot, .grid-preview')].map(e => e.scrollWidth - e.clientWidth))""")
        assert overflow == 0, (name, overflow)
        assert ev(r"""[...document.images].every(i => /^(?:\.?\/)(?!\/)/.test(i.getAttribute('src')) && new URL(i.src).origin === location.origin)""")
        assert not ev("/media_stale|fee_rule_missing|sandbox_environment|canEditQuote|not_approved/.test(document.body.innerText)")
        assert not errors, errors
        page.screenshot(path=out / f'{width}-{name}.png')
        checks.append(name)

    def login():
        page.fill('[name=username]', '买手')
        page.fill('[name=password]', '模拟登录测试账号')
        page.click('.auth-form button[type=submit]')

    def hold(path):
        ev('p => fixture.hold = p', path)

    def pending(path):
        wait('p => fixture.pending.has(p)', arg=path)

    def aborted(path):
        wait('p => fixture.aborts.includes(p)', arg=path)

    def shop(value):
        page.select_option('[data-input=target-shop]', str(value))

    def motion(selector, pseudo=None):
        target = loc(selector).first
        target.wait_for()
        for mode in ('no-preference', 'reduce'):
            page.emulate_media(reduced_motion=mode)
            name = target.evaluate('(el,p) => getComputedStyle(el,p).animationName', pseudo)
            assert (name == 'none') == (mode == 'reduce'), (selector, mode, name)

    def media_review():
        main = '.regenerate[data-slot=main]'
        detail = '.regenerate[data-slot=detail]'
        suite = loc('.media-grid.suite')
        assert suite.locator('.regenerate').count() == 6
        assert suite.locator('.quality-badge').all_inner_texts() == ['质检通过','未检查','需留意','未通过','未检查','质检通过']
        assert '尺寸标注与商品规格不符' in suite.inner_text()
        assert '文字靠近边缘' in suite.inner_text()
        assert not ev("/invalid_response|vision_review|自动通过|skipped|review_grid|stitched_review/.test(document.body.innerText)")
        assert '主图已更新' in loc('.suite-warning').inner_text()
        assert '详情套图（6 张）' in loc('.media-subhead').first.inner_text()
        assert '4 宫格总览图' in loc('.grid-preview').inner_text()
        assert '拼图文字需人工复核' in loc('.grid-preview').inner_text()
        loc('.grid-preview').evaluate("el => el.scrollIntoView({block:'start'})")
        check('quality')
        page.click('.grid-preview')
        preview = loc('.grid-viewer img')
        assert preview.evaluate('async i => { await i.decode(); return i.width }') > loc('.grid-preview img').evaluate('i => i.width')
        assert preview.get_attribute('src') == loc('.grid-preview img').get_attribute('src')
        check('grid')
        page.keyboard.press('Escape')
        page.click(main)
        assert loc('[role=alertdialog] .modal-desc').inner_text() == '重新生成主图后，其余 5 张配图会标为待更新，需要逐一核对或重生成，确认继续吗？'
        check('confirm-main')
        page.click('.modal-actions [data-action=close-modal]')
        assert not ev('fixture.regenerations')
        ev("fixture.pause='/products/1/media/main/regenerate'")
        page.click(main)
        page.click('[data-action=confirm-accept]')
        wait('!!fixture.resume')
        busy = '.media-slot[data-slot=main][aria-busy=true]'
        motion(busy + ' .media-progress')
        motion(busy + ' .spinner')
        assert loc(main).is_disabled() and loc('.media-slot[aria-busy=true]').count() == 1
        assert loc('.drawer-action-row[inert]').count()
        loc(main).dispatch_event('click')
        assert not loc('[role=alertdialog]').count()
        assert ev('fixture.regenerations') == [['main','POST','{}','VN','fixture']]
        check('generating-main')
        ev("fixture.pause='/products/1'; fixture.resume()")
        wait('!!fixture.resume')
        assert loc(main).is_disabled()
        ev('fixture.resume()')
        page.get_by_text('图片已重新生成，请人工核对后再审批', exact=True).wait_for()
        assert suite.locator('.stale-badge').count() == 5
        assert suite.locator('.media-slot').count() == 6 and not loc('.media-grid.variants').count()
        assert '主图主体清晰' in suite.inner_text() and '商品外观与实物一致' not in suite.inner_text()
        assert loc('.grid-preview img').get_attribute('src') == '/assets/sail-empty.webp'
        assert loc(main).is_enabled()
        check('updated-main')
        ev("fixture.pause='/products/1/media/detail/regenerate'")
        page.click(detail)
        wait('!!fixture.resume')
        assert not loc('[role=alertdialog]').count() and loc(detail).is_disabled()
        assert loc('.media-slot[data-slot=detail][aria-busy=true] .spinner').count()
        loc(detail).dispatch_event('click')
        assert ev('fixture.regenerations.slice(1)') == [['detail','POST','{}','VN','fixture']]
        check('generating-detail')
        ev('fixture.resume()')
        suite.get_by_text('文字完整清晰', exact=True).wait_for()
        assert suite.locator('.stale-badge').count() == 4 and loc(detail).is_enabled()
        assert not loc('.media-slot[data-slot=detail] .stale-badge').count()
        assert '主图主体清晰' in suite.inner_text()
        check('updated-detail')
        for status, reason in [(409,'该图位正在重新生成中，请稍候再试'), (409,'预算不足，无法重新生成图片，请调整日预算或稍后再试'),
                               (409,'已归档商品请先恢复后再审批'), (403,'仅运营或管理员可重新生成图片')]:
            ev('err => fixture.mediaError = err', [status, reason])
            page.click(detail)
            loc('.toast.is-error').filter(has_text=reason).wait_for()
            assert loc(detail).is_enabled() and suite.locator('.stale-badge').count() == 4
            loc('.toast.is-error .toast-close').click()
        assert not ev("fixture.requests.some(p => p.includes('/review?'))")
        ev("fixture.failDetail=true")
        page.click('.regenerate[data-slot=usage]')
        page.get_by_text('图片已重新生成，但详情读取失败，请刷新后人工核对', exact=True).wait_for()
        assert not loc('.regenerate,[data-action=review-mode]').count()
        check('refresh-failed')
        page.click('.empty-actions [data-action=retry-detail]')
        loc('.media-slot[data-slot=usage]').get_by_text('文字完整清晰').wait_for()
        assert suite.locator('.stale-badge').count() == 3
        assert ev("fixture.regenerations.filter(([slot]) => slot === 'usage').length") == 1
        loc('.toast.is-error .toast-close').click()
        ev('fixture.archived=true')
        page.click('[data-action=retry-detail]')
        page.get_by_text('商品已归档，恢复后才能重新生成图片。').wait_for()
        assert not loc('.regenerate').count()
        ev('fixture.archived=false')
        check('archived-media')

    try:
        page.goto(origin + '/?fixture=boot#/products')
        wait('!!fixture.resume')
        brand = ev("async () => (await import('/brand.js')).BRAND_NAME")
        assert loc('.boot-text').inner_text() == brand and brand in page.title()
        motion('.boot-mark .icon')
        motion('.boot-mark', '::after')
        check('boot')
        ev('fixture.resume()')
        loc('.auth-form').wait_for()
        assert loc('.auth-brand b').inner_text() == brand and page.title() == '登录' + brand
        check('login')
        ev("fixture.expire='/auth/login'")
        login()
        loc('.auth-form [role=alert]').wait_for()
        assert not page.input_value('[name=password]')
        ev("fixture.expire=null; fixture.pause='/auth/login'")
        login()
        wait('!!fixture.resume')
        motion('.auth-form button:disabled .spinner')
        assert '正在登录' in loc('.auth-form button').inner_text()
        check('logging-in')
        ev("fixture.pause='/products'; fixture.resume()")
        wait('!!fixture.resume')
        motion('main[aria-busy=true]', '::before')
        motion('.skeleton-cover')
        check('loading-products')
        ev('fixture.resume()')
        loc('.detail-link[data-id="1"]').wait_for()
        assert brand in page.title() and loc('.brand:visible b').inner_text() == brand
        assert loc('main').get_attribute('aria-busy') == 'false'
        assert ev("fixture.requests.find(p=>p.startsWith('/api/products?')).includes('env=live')")
        assert loc('button[data-page=providers]').count() and not loc('button[data-page=users]').count()
        check('formal')
        hold('/products')
        page.click('[data-action=refresh-products]')
        pending('/products')
        page.click('[data-env=sandbox]')
        aborted('/products')
        loc('.detail-link[data-id="3"]').wait_for()
        page.wait_for_timeout(700)
        assert loc('.detail-link').count() == 1 and loc('.environment-row .badge-warn').count()
        check('sandbox')
        hold('/products')
        page.click('[data-env=live]')
        pending('/products')
        page.select_option('[data-input=site]:visible', 'TH')
        wait('fixture.aborts.filter(p => p === "/products").length === 2')
        wait('fixture.requests.some(p => p.includes("env=live") && p.includes("siteCode=TH"))')
        loc('.detail-link[data-id="1"]').wait_for()
        page.select_option('[data-input=site]:visible', 'VN')
        page.click('.detail-link[data-id="1"]')
        loc('.stale-badge').wait_for()
        motion('.media-progress')
        assert loc('.media-progress').count() == 1
        assert loc('.media-grid.suite .media-slot').count() == 6
        assert loc('.manual-quote').count() and not loc('.drawer [data-action=archive-product]').count()
        assert loc('[data-action=review-mode]').count() and not loc('[data-action=export-product]').count()
        shop(1)
        wait("document.querySelector('.export-blockers')?.innerText.includes('本店运费')")
        assert loc('.export-blockers li').count() == 3
        loc('.export-blockers').scroll_into_view_if_needed()
        check('blockers')
        loc('.stale-badge').scroll_into_view_if_needed()
        check('stale')
        media_review()
        page.click('.drawer [data-action=close-drawer]')
        page.click('.detail-link[data-id="2"]')
        zip_button = '[data-format=zip]'
        loc(zip_button).wait_for()
        assert loc(zip_button).is_disabled() and not loc('.manual-quote').count()
        assert not loc('[data-action=review-mode]').count() and loc('[data-action=simulate-listing]').count()
        path = '/products/2/shop-evaluation'
        hold(path)
        shop(1)
        pending(path)
        shop(2)
        aborted(path)
        page.wait_for_timeout(700)
        assert not loc(zip_button).is_disabled() and not loc('.export-blockers').count()
        loc('.shop-result').scroll_into_view_if_needed()
        check('shop')
        ev('fixture.fail = true')
        page.click(zip_button)
        loc('[data-phase=failed]').wait_for()
        assert not loc(zip_button).is_disabled()
        check('failed')
        page.click(zip_button)
        for phase in ['preparing','downloading']:
            loc('[data-phase=' + phase + ']').wait_for()
            assert ev("""[...document.querySelectorAll('[data-format]')].every(b => b.disabled)""")
            ev("""document.querySelector('[data-format=csv]').dispatchEvent(new MouseEvent('click',{bubbles:true}))""")
        loc('[data-phase=done]').wait_for()
        assert ev('fixture.formats') == ['zip','zip']
        assert not loc('.toast.is-error').count()
        check('done')
        for fmt in ('csv','json'):
            if not loc('.export-options[open]').count():
                page.click('.export-options summary')
            page.click(f'[data-format={fmt}]')
            loc(f'[data-format={fmt}][data-phase=done]').wait_for()
        if loc('.export-options[open]').count():
            page.click('.export-options summary')
        shop(1)
        assert loc(zip_button).get_attribute('data-phase') == 'idle'
        loc('.export-blockers').wait_for()
        assert loc(zip_button).is_disabled()
        shop(2)
        page.click(zip_button)
        loc('[data-phase=downloading]').wait_for()
        shop(1)
        aborted('/products/2/export')
        page.wait_for_timeout(350)
        assert loc(zip_button).get_attribute('data-phase') == 'idle'
        assert sorted(Path(n).suffix for n in downloads) == ['.csv','.json','.zip'], downloads
        page.click('.drawer [data-action=close-drawer]')
        ev("location.hash='#/monitor'")
        launch = loc('.run-console button[type=submit]')
        launch.wait_for()
        ev("fixture.pause='/pipeline/runs'")
        launch.click()
        wait('!!fixture.resume')
        assert launch.is_disabled() and launch.locator('.spinner').count()
        ev('fixture.resume()')
        loc('.run-progress').get_by_text('正在排队', exact=False).first.wait_for()
        motion('.run-track .is-running')
        motion('.run-progress img')
        assert loc('.run-track .is-done').count() == 5 and loc('.run-track .is-running').count() == 1
        assert '制作商品图' in loc('.run-progress').inner_text()
        loc('.run-progress').evaluate("el => el.scrollIntoView({block:'center'})")
        check('making-images')
        ev('fixture.finished=true')
        loc('.run-progress').wait_for(state='detached')
        assert launch.is_enabled()
        ev("location.hash='#/providers'")
        page.click('[data-action=provider-test]')
        page.click('[data-action=provider-paid-test]')
        assert ev('fixture.probes') == [{}]
        check('paid-confirm')
        page.click('[data-action=confirm-accept]')
        wait('fixture.probes.length === 2')
        assert ev('fixture.probes[1]') == {'confirmPaidProbe': True}
        check('providers')
        page.click('details[data-detail-key^=service-] summary')
        page.fill('[data-input=provider-model]', '未提交的草稿')
        hold('/providers/image_gen/test')
        page.click('[data-action=provider-test]')
        pending('/providers/image_gen/test')
        ev("fixture.expire='/products'; location.hash='#/products'")
        loc('.auth-form').wait_for()
        aborted('/providers/image_gen/test')
        assert ev("""async () => {const {state:s} = await import('/store.js');
          return !s.auth.user && !s.auth.csrfToken && !s.products.items.length && !s.detail.open &&
            !Object.keys(s.providers.drafts).length && !s.providers.items.length}""")
        check('expired')
        ev("fixture.expire=null; fixture.restricted=true; history.replaceState(null,'','#/providers')")
        login()
        for route in ('providers','users'):
            ev("r => location.hash='#/'+r",route)
            loc(f'.page[data-page={route}] .empty-card').wait_for()
            assert not loc(f'button[data-page={route}]').count()
            check('denied-'+route)
        assert ev("fixture.requests.filter(p=>p==='/api/providers').length") == 1
        assert not ev("fixture.requests.includes('/api/users')")
        assert not ev("fixture.unexpected"), ev("fixture.unexpected")
        phases, aborts = ev('fixture.phases'), ev('fixture.aborts')
        page.goto(origin + '/?fixture=setup#/users')
        page.fill('[name=displayName]', '小林')
        for field in ['password','confirmPassword']:
            page.fill(f'[name={field}]','模拟首次密码填写')
        page.click('.auth-form button[type=submit]')
        loc('.forced-password').wait_for()
        check('setup')
        page.fill('[name=currentPassword]','模拟首次密码填写')
        for field in ['newPassword','confirmPassword']:
            page.fill(f'[name={field}]','模拟修改密码填写')
        page.click('form[data-form=password] button[type=submit]')
        wait("fixture.requests.includes('/api/users')")
        assert loc('button[data-page=users]').count() and not loc('button[data-page=providers]').count()
        check('password')
        page.goto(origin + '/?fixture=existing#/providers')
        loc('.page[data-page=providers] .empty-card').wait_for()
        assert not ev("fixture.requests.includes('/api/providers')")
        assert loc('button[data-page=users]').count() and not loc('button[data-page=providers]').count()
        check('existing')
        ev("location.hash='#/products'")
        page.click('.detail-link[data-id="1"]')
        loc('.regenerate[data-slot=main]').wait_for()
        assert loc('.regenerate').count() == 6
        page.goto(origin + '/?fixture=viewer#/products')
        ev("fixture.role='viewer'")
        login()
        page.click('.detail-link[data-id="1"]')
        page.get_by_text('仅运营或管理员可重新生成图片。',exact=True).wait_for()
        assert not loc('.regenerate').count() and loc('.grid-preview').count()
        assert not ev('fixture.unexpected') and not ev('fixture.regenerations')
        check('viewer-media')
        print(width, height, checks, phases, 'aborts',aborts, 'downloads',downloads,
              'overflow 0, errors',len(errors),flush=True)
    except Exception:
        print('Failed after', checks, errors, page.locator('body').inner_text()[-650:],flush=True)
        raise
    finally:
        page.close()


if __name__ == '__main__':
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = str(sock.getsockname()[1])
    server = subprocess.Popen(['node', 'serve.mjs'], cwd=root, env=dict(os.environ, PORT=port, HOST='127.0.0.1'))
    try:
        with sync_playwright() as playwright, tempfile.TemporaryDirectory(dir=root) as tmp:
            browser = playwright.chromium.launch(channel='msedge', headless=True)
            print('Edge', browser.version, flush=True)
            for size in [(1280,800),(375,812)]:
                for mode in ('native', 'reduce', 'fallback'):
                    transitions(browser, 'http://127.0.0.1:' + port, *size, mode)
                smoke(browser, 'http://127.0.0.1:' + port, *size, Path(os.getenv('WEB_SCREENSHOTS',tmp)))
            browser.close()
    finally:
        server.terminate()
        server.wait()
