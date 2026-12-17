import sys, runpy, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
script = sys.argv[1]; sys.argv = sys.argv[1:]
runpy.run_path(script, run_name="__main__")
