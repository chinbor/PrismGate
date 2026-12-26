from pathlib import Path
import json
root=Path(__file__).resolve().parents[1]
v=json.loads((root/'version.json').read_text(encoding='utf-8'))
m=json.loads((root/'extension/manifest.json').read_text(encoding='utf-8'))
assert m['version']=='1.0.5'
assert m['version'] in '\n'.join(v['highlights']) and m['version'] in '\n'.join(v['highlights_en'])
assert '手动' in '\n'.join(v['highlights']) and 'every browser profile' in '\n'.join(v['highlights_en'])
html=(root/'admin.html').read_text(encoding='utf-8')
assert 'id="extensionUpgradeNotice"' in html and '"extension-upgrade-notice":' in html
assert 'href="/admin/extension"' in html
notice_block = html.split('id="extensionUpgradeNotice"', 1)[1].split('</div>', 1)[0]
assert "releases/download/" not in notice_block
assert m['version'] in notice_block
assert m['version'] in html.split('"extension-upgrade-notice":', 1)[1].split('\n', 1)[0]
web_index=(root/'web/index.html').read_text(encoding='utf-8')
web_i18n=(root/'web/js/i18n.js').read_text(encoding='utf-8')
assert m['version'] in web_index.split('id="extensionUpgradeNotice"', 1)[1].split('</div>', 1)[0]
assert m['version'] in web_i18n.split('"extension-upgrade-notice":', 1)[1].split('\n', 1)[0]
popup_html=(root/'extension/popup.html').read_text(encoding='utf-8')
assert 'id="extensionVersion"' in popup_html and f"v{m['version']}" in popup_html
assert '@version      1.1.2' in (root/'tools/muse2api_cookie_importer.user.js').read_text(encoding='utf-8')
print('PASS: bilingual upgrade notice, version badge, release instructions and download link')
