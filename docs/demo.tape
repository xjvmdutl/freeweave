# README demo GIF, recorded with VHS (https://github.com/charmbracelet/vhs):
#
#   brew install vhs
#   cd examples/cloudflare-edge
#   freeweave keys add cloudflare        # do this first, outside the recording
#   export WORKER_URL=https://fw-edge-demo-api.<your-subdomain>.workers.dev   # printed by `up`
#   vhs ../../docs/demo.tape             # writes docs/demo.gif
#
# The recording never shows a token: keys are added before it starts.

Output ../../docs/demo.gif

Set Shell "bash"
Set FontSize 16
Set Width 1200
Set Height 720
Set TypingSpeed 40ms
Set Theme "Catppuccin Mocha"

Type "npx freeweave status" Enter
Sleep 4s

Type "npx freeweave plan --live" Enter
Sleep 4s

Type "npx freeweave up --yes" Enter
Sleep 25s

Type "curl -s -X POST $WORKER_URL/visit" Enter
Sleep 4s
