// A question about terminology is not a hint. New teacher replies can
// identify the help explicitly. For older replies require both a direct
// request and a concrete step, never the question button alone.
const heading=/^(?:#{1,6}[ \t]+(关键提示|提示|参考答案|参考解答|题意澄清)[ \t]*[：:]?[ \t]*\r?\n|(?:【(关键提示|提示|参考答案|参考解答|题意澄清)】|(关键提示|提示|参考答案|参考解答|答案|题意澄清)[：:])[ \t]*)/u
const askForHelp=/^(?:老师[，, ]*)?(?:能不能|能否|可以|能|请|麻烦)?你?(?:再|直接)?(?:给出|给|提供|告诉|展示|看看?|来)?我?(?:一下|一[个点步条些]|点|个)?(?:关键提示|提示|关键步骤|解题思路|参考答案|参考解答|答案|解法)(?:[吗吧呢一下，,。！!？?：:\s]|$)/u
const clarification=/^(?:请问|请|能否|只)?(?:解释|澄清|说明|什么意思|什么叫|什么是|单位|题意|格式|题目要求)|(?:是什么意思|的意思是|单位是|用什么单位|怎么读|什么格式)/u
const step=/^(?:第[一1]步[，、：: ]*|(?:可以|你可以|你|试着|不妨|我们)?先?(?:把|将|用|从|令|设|代入|计算|算|数|写出|画出|找出|拆|分解|移项|两边|取|选择|选[ A-H]))\s*\S+/u
const refusal=/^(?:我|我们|老师|你)?(?:先|暂时|现在)?(?:不(?:能|会|要|给|提示|提供)|无法|没有|自己|独立|再试|试试看|想一想|加油)/u

export function helpEvidence(request,reply,tagged){
  const question=request.replace(/^【先问老师 #\d+】[ \t]*(?:先别判分(?:或换题，解惑后留在原题。)?)?/u,'').trim()
  const text=reply.trim()
  if(!text||/^(?:>|~~~|\x60\x60\x60)/u.test(text))return
  const match=heading.exec(text)
  const label=match?.[1]??match?.[2]??match?.[3]
  const body=text.slice(match?.[0].length??0).trim()
  if(!body||label==='题意澄清')return
  if(label)return /答案|解答/u.test(label)?'reference':'hint'
  if(clarification.test(question)||refusal.test(body))return
  if(/^(?:正确|参考)?答案(?:是|为)\s*\S+/u.test(body))return 'reference'
  if(askForHelp.test(question)){
    if(step.test(body))return 'hint'
    if(/答案/u.test(question)&&/^(?:[A-H]|-?\d+(?:\.\d+)?)[。.!！]?$/u.test(body))return 'reference'
    return 'uncertain'
  }
  if(tagged)return 'uncertain'
}
