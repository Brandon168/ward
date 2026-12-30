"""Check the built product itself, including both extension bundles."""
import base64
import os
from pathlib import Path
import plistlib
import sys

app = Path(sys.argv[1])
plugins = app / 'PlugIns'
provider = plugins / 'WardAutoFill.appex'
safari = plugins / 'WardSafari.appex'

def info(bundle):
    with (bundle / 'Info.plist').open('rb') as f:
        result = plistlib.load(f)
    assert os.access(bundle / result['CFBundleExecutable'], os.X_OK), bundle
    return result

base = info(app)
for extension, suffix, point, principal in (
    (provider, 'AutoFill', 'authentication-services-credential-provider-ui', 'Provider'),
    (safari, 'Safari', 'Safari.web-extension', 'Handler')
):
    plist = info(extension)
    assert plist['CFBundleIdentifier'] == base['CFBundleIdentifier'] + '.' + suffix
    for name in ('WardAppGroup','WardKeyGroup','CFBundleVersion','CFBundleShortVersionString'):
        assert plist[name] and plist[name] == base[name] and '$(' not in plist[name], name
    config = plist['NSExtension']
    assert config['NSExtensionPointIdentifier'] == 'com.apple.' + point
    assert config['NSExtensionPrincipalClass'] == 'Ward' + suffix + '.' + principal
    if extension == provider:
        capabilities = config['NSExtensionAttributes']['ASCredentialProviderExtensionCapabilities']
        for key in ('ProvidesPasswords','ProvidesPasskeys','ProvidesOneTimeCodes',
                    'SupportsSavePasswordCredentials','SupportsGeneratePasswordCredentials'):
            assert capabilities[key], key

for source, destination in ((Path('../dist/shared'),app/'shared'),(Path('.build/Safari'),safari)):
    for src in source.rglob('*'):
        if src.is_file():
            assert src.read_bytes() == (destination / src.relative_to(source)).read_bytes(), src
assert (app/'shared/ward.js').read_bytes() == (safari/'ward.js').read_bytes()
assert (safari/'safari.js').read_bytes() == Path('Web/safari.js').read_bytes()
assert base['UILaunchScreen']['UIColorName'] == 'Launch' and (app/'Assets.car').is_file()
assert base['CFBundleIcons']['CFBundlePrimaryIcon']['CFBundleIconName'] == 'AppIcon'
assert base['WardUIHost'] == Path('../apple/Page/host-version').read_text().strip()
if base['WardUIURL'] or base['WardUIKey']:
    assert base['WardUIURL'].startswith('https://') and len(base64.b64decode(base['WardUIKey'],validate=True)) == 32
    assert int(base['WardUIVersion']) > 0, 'An app with updates needs its built-in page version'
print('Updates', 'from version '+base['WardUIVersion'] if base['WardUIURL'] else 'off')
print('Verified embedded app, AutoFill, Safari and local UI assets', app)
