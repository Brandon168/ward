"""Check the built product itself, including both extension bundles."""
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

for src in Path('.build/Safari').rglob('*'):
    if src.is_file():
        assert src.read_bytes() == (safari / src.relative_to('.build/Safari')).read_bytes(), src
assert (safari/'safari.js').read_bytes() == Path('Web/safari.js').read_bytes()
# The app's screens are native: no web page ships in it.
assert not (app/'shared').exists()
assert base['NSCameraUsageDescription']
assert base['UILaunchScreen']['UIColorName'] == 'Launch' and (app/'Assets.car').is_file()
assert base['CFBundleIcons']['CFBundlePrimaryIcon']['CFBundleIconName'] == 'AppIcon'
print('Verified embedded app, AutoFill, Safari and local UI assets', app)
