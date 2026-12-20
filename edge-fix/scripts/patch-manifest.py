#!/data/data/com.termux/files/usr/bin/python3
"""
patch-manifest.py - Robust XML-based manifest patcher for Edge Canary privacy fix.
Uses ElementTree for proper XML parsing instead of fragile regex.

Usage: python3 patch-manifest.py <manifest.xml> <config-dir>
"""

import sys
import os
import shutil
import xml.etree.ElementTree as ET

ANDROID_NS = "http://schemas.android.com/apk/res/android"
# Register the namespace so ET doesn't mangle it
ET.register_namespace("android", ANDROID_NS)


def android_attr(name):
    """Return fully qualified android: attribute name."""
    return f"{{{ANDROID_NS}}}{name}"


# Forward-compat android: attributes that apktool's framework can't compile
# ("attribute ... not found") on newer Edge builds. The CORRECT fix is to install
# a matching framework so apktool recognizes them:
#     apktool if ~/android-sdk/platforms/android-36/android.jar
# DO NOT strip android:nativeService — Edge 154 declares its sandboxed renderer
# services (NativeOnlySandboxedProcessService0/1) as native-only with NO Java
# class; stripping the attribute makes Android look for a Java class that doesn't
# exist -> ClassNotFoundException -> instant crash of every renderer (confirmed
# via Pixel logcat 2026-09-03). Keep this list EMPTY unless an attribute is truly
# a droppable hint AND no framework knows it; prefer updating the apktool framework.
STRIP_ATTRIBUTES = []


def strip_unknown_attributes(root):
    """Drop forward-compat android: attributes apktool's framework can't compile."""
    removed = 0
    for elem in root.iter():
        for attr in STRIP_ATTRIBUTES:
            qn = android_attr(attr)
            if qn in elem.attrib:
                del elem.attrib[qn]
                print(f"  [x] Stripped attribute: android:{attr} from <{elem.tag}>")
                removed += 1
    return removed


def read_config(filepath):
    """Read a config file, skip comments and blanks."""
    entries = []
    with open(filepath, "r") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#"):
                entries.append(line)
    return entries


def strip_permissions(root, config_dir):
    """Remove tracking permissions from manifest root."""
    permissions = read_config(os.path.join(config_dir, "strip-permissions.list"))
    removed = 0

    for perm in permissions:
        # Find and remove <uses-permission> and <uses-permission-sdk-23>
        for tag in ["uses-permission", "uses-permission-sdk-23"]:
            for elem in root.findall(tag):
                if elem.get(android_attr("name")) == perm:
                    root.remove(elem)
                    print(f"  [x] Stripped permission: {perm}")
                    removed += 1
    return removed


def strip_components(root, config_dir):
    """Remove tracker components from <application> element."""
    components = read_config(os.path.join(config_dir, "strip-components.list"))
    app_elem = root.find("application")
    if app_elem is None:
        print("  ERROR: No <application> element found!")
        return 0

    removed = 0
    for entry in components:
        parts = entry.split("|", 1)
        if len(parts) != 2:
            print(f"  [!] Invalid format: {entry}")
            continue
        comp_type, comp_name = parts

        # Find matching elements by android:name attribute
        for elem in list(app_elem):
            if elem.tag == comp_type and elem.get(android_attr("name")) == comp_name:
                app_elem.remove(elem)
                print(f"  [x] Stripped {comp_type}: {comp_name}")
                removed += 1
    return removed


def strip_queries(root, config_dir):
    """Remove device ID package queries from <queries> element."""
    packages = read_config(os.path.join(config_dir, "strip-queries.list"))
    removed = 0

    for queries_elem in root.findall("queries"):
        for pkg in packages:
            for elem in list(queries_elem):
                if elem.tag == "package" and elem.get(android_attr("name")) == pkg:
                    queries_elem.remove(elem)
                    print(f"  [x] Stripped query: {pkg}")
                    removed += 1
    return removed


def strip_metadata(root, config_dir):
    """Remove tracker meta-data entries from <application> and root."""
    meta_names = read_config(os.path.join(config_dir, "strip-metadata.list"))
    removed = 0

    # Search in <application> and root
    for parent in [root, root.find("application")]:
        if parent is None:
            continue
        for meta_name in meta_names:
            for elem in list(parent):
                if elem.tag == "meta-data" and elem.get(android_attr("name")) == meta_name:
                    parent.remove(elem)
                    print(f"  [x] Stripped meta-data: {meta_name}")
                    removed += 1

    return removed


def validate_manifest(root, config_dir):
    """Return semantic errors found after applying the manifest config."""
    errors = []
    app_elem = root.find("application")

    for perm in read_config(os.path.join(config_dir, "strip-permissions.list")):
        for tag in ("uses-permission", "uses-permission-sdk-23"):
            if any(
                elem.get(android_attr("name")) == perm
                for elem in root.findall(tag)
            ):
                errors.append(f"permission remains: {perm}")

    if app_elem is None:
        errors.append("application element is missing")
    else:
        for entry in read_config(os.path.join(config_dir, "strip-components.list")):
            parts = entry.split("|", 1)
            if len(parts) != 2:
                errors.append(f"invalid component config entry: {entry}")
                continue
            comp_type, comp_name = parts
            if any(
                elem.tag == comp_type
                and elem.get(android_attr("name")) == comp_name
                for elem in list(app_elem)
            ):
                errors.append(f"component remains: {comp_type}|{comp_name}")

        want_debuggable = debuggable_requested()
        is_debuggable = app_elem.get(android_attr("debuggable")) == "true"
        if want_debuggable and not is_debuggable:
            errors.append("application is not android:debuggable=true")
        if not want_debuggable and is_debuggable:
            errors.append("application is android:debuggable=true but EDGE_FIX_DEBUGGABLE=0")

    query_names = {
        elem.get(android_attr("name"))
        for queries_elem in root.findall("queries")
        for elem in list(queries_elem)
        if elem.tag == "package"
    }
    for package in read_config(os.path.join(config_dir, "strip-queries.list")):
        if package in query_names:
            errors.append(f"package query remains: {package}")

    metadata_parents = [root]
    if app_elem is not None:
        metadata_parents.append(app_elem)
    metadata_names = {
        elem.get(android_attr("name"))
        for parent in metadata_parents
        for elem in list(parent)
        if elem.tag == "meta-data"
    }
    for name in read_config(os.path.join(config_dir, "strip-metadata.list")):
        if name in metadata_names:
            errors.append(f"meta-data remains: {name}")

    for elem in root.iter("meta-data"):
        if elem.get(android_attr("value")) == "@null":
            errors.append(
                f"@null meta-data remains: {elem.get(android_attr('name'), '???')}"
            )

    return errors


def debuggable_requested() -> bool:
    """True unless EDGE_FIX_DEBUGGABLE=0: whether the build sets android:debuggable."""
    return os.environ.get("EDGE_FIX_DEBUGGABLE", "1") != "0"


def main():
    if len(sys.argv) < 3:
        print(f"Usage: {sys.argv[0]} <manifest.xml> <config-dir>")
        sys.exit(1)

    manifest_path = sys.argv[1]
    config_dir = sys.argv[2]

    if not os.path.isfile(manifest_path):
        print(f"ERROR: Manifest not found: {manifest_path}")
        sys.exit(1)

    # Backup original
    backup_path = manifest_path + ".orig"
    if not os.path.exists(backup_path):
        shutil.copy2(manifest_path, backup_path)

    # Parse XML
    tree = ET.parse(manifest_path)
    root = tree.getroot()

    print("=== Stripping tracking permissions ===")
    n_perms = strip_permissions(root, config_dir)

    print("\n=== Stripping tracker components ===")
    n_comps = strip_components(root, config_dir)

    print("\n=== Stripping device ID package queries ===")
    n_queries = strip_queries(root, config_dir)

    print("\n=== Stripping tracker meta-data ===")
    n_meta = strip_metadata(root, config_dir)

    print("\n=== Stripping forward-compat attributes apktool can't compile ===")
    n_attrs = strip_unknown_attributes(root)

    # Make Chromium read /data/local/tmp/chrome-command-line (which carries
    # --load-extension for the CFC bridge and the memory/GPU flags). Chromium
    # gates that on BuildInfo.isDebugAndroid(), which returns
    # (ApplicationInfo.flags & FLAG_DEBUGGABLE) != 0 — so debuggable=true is a
    # version-robust replacement for the fragile isDebugAndroid() smali patch
    # (whose target classes moved/were minified in Edge 154). Tradeoff: also
    # allows JDWP attach (acceptable on a personal device; CDP is already open).
    # (Ruled out 2026-09-03: debuggable does NOT affect the dark-theme bug — that
    # was the APKEditor MERGE reprocessing resources.arsc. Install the SPLIT
    # bundle, not the merged APK, to keep the dark theme working.)
    #
    # EDGE_FIX_DEBUGGABLE=0 skips it. Chromium also reads the flags file when
    # Settings.Global.debug_app names the package (CommandLineInitUtil checks
    # debug_app OR isDebugAndroid()), so a non-debuggable build keeps its flags
    # as long as `settings put global debug_app com.microsoft.emmx.canary` is set.
    # Non-debuggable lets ART use AOT-compiled code (debuggable apps run JIT/
    # interpreted) at the cost of depending on that setting.
    app_elem = root.find("application")
    if not debuggable_requested():
        print("\n=== Leaving <application> non-debuggable (EDGE_FIX_DEBUGGABLE=0) ===")
        if app_elem is not None and app_elem.get(android_attr("debuggable")) is not None:
            del app_elem.attrib[android_attr("debuggable")]
        print("  [x] Flag reading relies on Settings.Global.debug_app")
    else:
        print("\n=== Enabling command-line flag reading (android:debuggable) ===")
        if app_elem is not None:
            app_elem.set(android_attr("debuggable"), "true")
            print("  [x] Set android:debuggable=true on <application>")
        else:
            print("  ERROR: <application> not found — cannot set debuggable!")

    # Remove @null meta-data entries to avoid apktool compilation issues
    # (apktool compiles @null to @0x00000000 which GMS rejects as invalid)
    # Removing the entries entirely is safer than replacing with "0"
    print("\n=== Removing @null meta-data entries ===")
    for parent in [root, root.find("application")]:
        if parent is None:
            continue
        to_remove = []
        for elem in list(parent):
            if elem.tag == "meta-data":
                val = elem.get(android_attr("value"))
                if val == "@null":
                    name = elem.get(android_attr("name"), "???")
                    # Keep com.google.android.gms.version - GMS requires it
                    if name == "com.google.android.gms.version":
                        # Set to the GMS SDK version the APK was compiled against.
                        # This must match @integer/google_play_services_version.
                        # Value 12451000 corresponds to play-services 18.x used by Edge.
                        elem.set(android_attr("value"), "12451000")
                        print(f"  [x] Fixed {name}: @null -> 12451000")
                    else:
                        to_remove.append((parent, elem, name))
        for p, e, n in to_remove:
            p.remove(e)
            print(f"  [x] Removed @null meta-data: {n}")

    # Write patched manifest
    tree.write(manifest_path, encoding="utf-8", xml_declaration=True)

    # Post-process: fix the android namespace prefix
    # ElementTree writes ns0: instead of android: by default for some versions
    with open(manifest_path, "r") as f:
        content = f.read()

    # Fix namespace declaration if needed
    content = content.replace("ns0:", "android:")
    content = content.replace("xmlns:ns0=", "xmlns:android=")
    content = content.replace("ns1:", "android:")
    content = content.replace("xmlns:ns1=", "xmlns:android=")

    with open(manifest_path, "w") as f:
        f.write(content)

    print(f"\n=== Manifest surgery complete ===")
    print(f"  Permissions stripped: {n_perms}")
    print(f"  Components stripped: {n_comps}")
    print(f"  Queries stripped: {n_queries}")
    print(f"  Meta-data stripped: {n_meta}")
    print(f"  Attributes stripped: {n_attrs}")
    print(f"  Total removals: {n_perms + n_comps + n_queries + n_meta + n_attrs}")
    print(f"  Backup saved: {backup_path}")

    # Validate both XML syntax and the configured postconditions.
    try:
        validated_root = ET.parse(manifest_path).getroot()
    except ET.ParseError as e:
        print(f"  ERROR: XML validation issue: {e}")
        sys.exit(1)

    validation_errors = validate_manifest(validated_root, config_dir)
    if validation_errors:
        for error in validation_errors:
            print(f"  ERROR: Manifest validation failed: {error}")
        sys.exit(1)
    print("  XML + semantic validation: PASS")


if __name__ == "__main__":
    main()
