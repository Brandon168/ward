"""Emit an unsigned-by-default Xcode project from the local Ward checkout."""
import hashlib
import plistlib
import re
import shutil
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
build = root / ".build"
shared = root.parent / "dist/shared"
if not (shared / "index.html").is_file() or any(p.is_symlink() for p in shared.rglob("*")):
    sys.exit("Build the shared Ward UI into dist/shared first (local files only)")
if not (build / "argon/include/argon2.h").is_file():
    sys.exit("Run apple/argon.sh first")
for name in ("shared", "Safari"):
    dst = build / name
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(shared, dst)
    if name == "Safari":
        shutil.copytree(root / "Web", dst, dirs_exist_ok=True)
        html = (dst / "index.html").read_text()
        if "<script" not in html:
            sys.exit("Missing shared Ward script")
        (dst / "index.html").write_text(html.replace("<script", '<script src="safari.js"></script>\n  <script', 1))

# The native locked screen copies popup.css tokens. Fail if they drift apart.
css = (shared / "popup.css").read_text()
themes = [dict(re.findall(r"--([\w-]+): #(\w+)", css[css.index(rule):].split("}")[0])) for rule in (":root {", ':root[data-theme="light"]')]
for name, *pair in re.findall(r"let (\w+) = token\(0x(\w+),0x(\w+)\)", (root / "UI/Gate.swift").read_text()):
    want = [(v * 2 if len(v) == 3 else v) for v in (theme[name] for theme in themes)]
    if pair != want:
        sys.exit(f"Gate.swift {name} is {pair}, popup.css has {want}")

palette = re.search(r"const PALETTE = \[(.*?)\]", (root.parent / "popup.js").read_text())[1]
if re.findall(r"#(\w{6})", palette) != re.findall(r"0x(\w{6})", (root / "UI/Picker.swift").read_text()):
    sys.exit("Picker.swift and popup.js differ on the avatar palette")

lists = dict(re.findall(r"export const PSL_(EXACT|WILDCARD|EXCEPTION) = `\n(.*?)`;", (root.parent / "vendor/public_suffix_list.js").read_text(), re.S))
(build / "psl.txt").write_text("\n" + "".join(mark + rule + "\n" for kind, mark in (("EXACT", ""), ("WILDCARD", "*."), ("EXCEPTION", "!"))
                                          for rule in lists[kind].split()))

objects = {}
refs = {}
def obj(isa, **kwargs):
    oid = hashlib.sha256(str(len(objects)).encode()).hexdigest()[:24].upper()
    objects[oid] = dict(isa=isa, **kwargs)
    return oid

def file(path, kind):
    if path not in refs:
        refs[path] = obj("PBXFileReference", lastKnownFileType=kind, path=path, sourceTree="SOURCE_ROOT")
    return refs[path]

def config(settings):
    items = [obj("XCBuildConfiguration", name=name, buildSettings={**settings,
             "SWIFT_OPTIMIZATION_LEVEL": "-O" if name == "Release" else "-Onone"})
             for name in ["Debug","Release"]]
    return obj("XCConfigurationList", buildConfigurations=items, defaultConfigurationName="Release",
               defaultConfigurationIsVisible="0")

def phase(isa, files, **kwargs):
    return obj(isa, files=[obj("PBXBuildFile", fileRef=f) for f in files],
               buildActionMask="2147483647", runOnlyForDeploymentPostprocessing="0", **kwargs)

def plist(name, value):
    (build / name).write_bytes(plistlib.dumps(value))

base = config(dict(SDKROOT="iphoneos", IPHONEOS_DEPLOYMENT_TARGET="18.0", TARGETED_DEVICE_FAMILY="1,2",
                   SWIFT_VERSION="5.0", CLANG_ENABLE_MODULES="YES", CODE_SIGNING_ALLOWED="NO",
                   WARD_ID="org.example.Ward", WARD_GROUP="group.$(WARD_ID)", WARD_KEY_GROUP="$(AppIdentifierPrefix)$(WARD_ID)",
                   WARD_UI_VERSION="0", WARD_UI_URL="", WARD_UI_KEY="",
                   DEVELOPMENT_TEAM="$(WARD_TEAM)", CODE_SIGN_STYLE="Manual",
                   HEADER_SEARCH_PATHS="$(SRCROOT)/.build/argon/include",
                   SWIFT_OBJC_BRIDGING_HEADER=".build/argon/include/argon2.h"))
sources = [file(str(p.relative_to(root)), "sourcecode.swift") for p in sorted((root/"Core").glob("*.swift"))]
sources += [file(".build/argon/src/"+p+".c", "sourcecode.c.c")
            for p in ("argon2","core","encoding","ref","thread","blake2/blake2b")]
targets, embeds, dependencies, products = [], [], [], []
main = obj("PBXGroup", children=[], sourceTree="<group>")
project = obj("PBXProject", buildConfigurationList=base, mainGroup=main, projectDirPath="", projectRoot="",
              compatibilityVersion="Xcode 14.0", developmentRegion="en", knownRegions=["en","Base"], targets=targets)
for name in ("AutoFill", "Safari", "App"):
    app = name == "App"
    product = "Ward" if app else "Ward" + name
    info = dict(CFBundleIdentifier="$(PRODUCT_BUNDLE_IDENTIFIER)", CFBundleName="$(PRODUCT_NAME)",
                CFBundleDisplayName="Ward", CFBundleVersion="$(CURRENT_PROJECT_VERSION)", CFBundleInfoDictionaryVersion="6.0",
                CFBundleShortVersionString="$(MARKETING_VERSION)", CFBundleExecutable="$(EXECUTABLE_NAME)",
                CFBundlePackageType="APPL" if app else "XPC!", WardAppGroup="$(WARD_GROUP)", WardKeyGroup="$(WARD_KEY_GROUP)",
                NSFaceIDUsageDescription="Unlock Ward to use your saved credentials.")
    entitlements = {"com.apple.security.application-groups":["$(WARD_GROUP)"], "keychain-access-groups":["$(WARD_KEY_GROUP)"]}
    if name != "Safari":
        entitlements["com.apple.developer.authentication-services.autofill-credential-provider"] = True
    if app:
        # Where a newer shared page comes from (scripts/ward-ui.mjs settings). Empty in a plain checkout: no updates.
        info.update(WardUIVersion="$(WARD_UI_VERSION)", WardUIURL="$(WARD_UI_URL)", WardUIKey="$(WARD_UI_KEY)",
                    WardUIHost=(root.parent / "apple/Page/host-version").read_text().strip(),
                    NSLocalNetworkUsageDescription="Ward connects to your vault server and checks for app updates on your home network.")
        info.update(UILaunchScreen={"UIColorName":"Launch"},
                    UISupportedInterfaceOrientations=["UIInterfaceOrientation" + direction for direction in
                        ("Portrait","PortraitUpsideDown","LandscapeLeft","LandscapeRight")],
                    UIApplicationSceneManifest={"UIApplicationSupportsMultipleScenes":False,
                    "UISceneConfigurations":{"UIWindowSceneSessionRoleApplication":[{"UISceneDelegateClassName":"$(PRODUCT_MODULE_NAME).Scene"}]}})
    elif name == "AutoFill":
        caps = {k:True for k in ("ProvidesPasswords","ProvidesPasskeys","ProvidesOneTimeCodes","SupportsSavePasswordCredentials","SupportsGeneratePasswordCredentials")}
        caps["SupportsGeneratePasswordCredentialsWithUI"] = False
        info["NSExtension"] = dict(NSExtensionPointIdentifier="com.apple.authentication-services-credential-provider-ui",
            NSExtensionPrincipalClass="$(PRODUCT_MODULE_NAME).Provider",
            NSExtensionAttributes={"ASCredentialProviderExtensionCapabilities":caps,"ASCredentialProviderExtensionShowsConfigurationUI":True})
    else:
        info["NSExtension"] = dict(NSExtensionPointIdentifier="com.apple.Safari.web-extension",
            NSExtensionPrincipalClass="$(PRODUCT_MODULE_NAME).Handler")
    plist(name+".plist", info)
    plist(name+".entitlements", entitlements)
    settings = dict(PRODUCT_BUNDLE_IDENTIFIER="$(WARD_ID)" + ("" if app else "."+name), PRODUCT_NAME=product,
                    INFOPLIST_FILE=".build/"+name+".plist", CODE_SIGN_ENTITLEMENTS=".build/"+name+".entitlements",
                    PROVISIONING_PROFILE_SPECIFIER="$(WARD_"+name.upper()+"_PROFILE)", CURRENT_PROJECT_VERSION="9",
                    MARKETING_VERSION="0.1.0", APPLICATION_EXTENSION_API_ONLY="NO" if app else "YES",
                    SKIP_INSTALL="NO" if app else "YES", LD_RUNPATH_SEARCH_PATHS="$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks")
    own = [file(str(p.relative_to(root)), "sourcecode.swift") for p in sorted((root/name).glob("*.swift"))]
    if name != "Safari":
        own += [file(str(p.relative_to(root)), "sourcecode.swift") for p in sorted((root/"UI").glob("*.swift"))]
    shutil.copyfile(build / "argon/LICENSE", build / "Argon2-LICENSE")
    assets = [file(".build/Argon2-LICENSE","text"), file(".build/psl.txt","text")]
    if app:
        settings["ASSETCATALOG_COMPILER_APPICON_NAME"] = "AppIcon"
        assets += [file(".build/shared","folder"), file("Assets.xcassets","folder.assetcatalog")]
    elif name == "Safari":
        for p in sorted((build/"Safari").iterdir()):
            assets.append(file(str(p.relative_to(root)), "folder" if p.is_dir() else "text"))
    phases = [phase("PBXSourcesBuildPhase", sources+own), phase("PBXFrameworksBuildPhase", []), phase("PBXResourcesBuildPhase", assets)]
    if app:
        phases.append(phase("PBXCopyFilesBuildPhase", embeds, dstPath="", dstSubfolderSpec="13", name="Embed App Extensions"))
    ref = obj("PBXFileReference", explicitFileType="wrapper.application" if app else "wrapper.app-extension",
              path=product+(".app" if app else ".appex"), sourceTree="BUILT_PRODUCTS_DIR")
    products.append(ref)
    target = obj("PBXNativeTarget", name=product, productName=product, productReference=ref,
                 productType="com.apple.product-type." + ("application" if app else "app-extension"),
                 buildConfigurationList=config(settings), buildPhases=phases, buildRules=[], dependencies=dependencies if app else [])
    targets.append(target)
    if not app:
        embeds.append(ref)
        proxy = obj("PBXContainerItemProxy", containerPortal=project, proxyType="1", remoteGlobalIDString=target, remoteInfo=product)
        dependencies.append(obj("PBXTargetDependency", target=target, targetProxy=proxy))
objects[main]["children"] = list(refs.values()) + products
out = root / "Ward.xcodeproj"
out.mkdir(exist_ok=True)
(out/"project.pbxproj").write_bytes(plistlib.dumps(dict(archiveVersion="1", classes={}, objectVersion="56", objects=objects, rootObject=project)))
