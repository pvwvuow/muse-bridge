import json, os
os.chdir(os.path.join(os.path.dirname(__file__), '..'))
install = open('user-package/INSTALL.md').read()
bridge = open('user-package/bridge.py').read()
with open('src/assets.js','w') as f:
    f.write('// Generated from user-package/ — regenerate after editing those files:\n')
    f.write('// python3 scripts/gen-assets.py\n')
    f.write(f'export const INSTALL_TEXT = {json.dumps(install, ensure_ascii=False)};\n')
    f.write(f'export const BRIDGE_PY = {json.dumps(bridge, ensure_ascii=False)};\n')
print('assets regenerated')
