"""Process-local workaround for Python 3.13 platform queries on stalled WMI.

Blender's Python startup can otherwise wait indefinitely in platform's WMI OS
query before any task script runs. platform retains its standard Win32 fallback.
This changes host metadata discovery only, never geometry/render/device settings.
"""
import platform
import sys

if sys.platform == 'win32':
    platform._wmi = None
    print('PINE_STARTUP: platform uses standard Win32 fallback; WMI disabled in this child only', flush=True)
