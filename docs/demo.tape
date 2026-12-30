# Records docs/demo.gif from the real CLI, on a throwaway project with made-up data:
#   npm run build && bash docs/demo-setup.sh && vhs docs/demo.tape
Output docs/demo.gif
Set Shell "bash"
Set FontSize 15
Set Width 1120
Set Height 960
Set Padding 20
Set Theme "TokyoNight"
Set TypingSpeed 45ms
Set Framerate 20

Hide
Type "export PATH=/tmp/vetdock-demo/bin:$PATH PS1='$ ' && cd /tmp/vetdock-demo/my-app && clear"
Enter
Sleep 1s
Show

Type "vetdock scan ."
Sleep 400ms
Enter
Sleep 7s

Hide
Type "clear"
Enter
Show
Type "vetdock audit --config ../mcp.json"
Sleep 400ms
Enter
Sleep 7s

Hide
Type "clear"
Enter
Show
Type "vetdock check expresss"
Sleep 400ms
Enter
Sleep 4s
Type "vetdock inspect npm:@modelcontextprotocol/server-memory"
Sleep 400ms
Enter
Sleep 8s
