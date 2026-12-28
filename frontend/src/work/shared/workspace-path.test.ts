/** 工作区路径工具离线自测：esbuild 打包后 node 直接跑 */
import { dirOfPath, normalizeWorkspacePath } from './workspace-path'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

check('Linux 文件取父目录', dirOfPath('/home/a/proj/index.html') === '/home/a/proj')
check('Linux 根下文件取根目录', dirOfPath('/index.html') === '/')
check('Linux 根下路径取根', dirOfPath('/home') === '/')
check('Linux 带尾分隔符的目录取父级', dirOfPath('/home/a/') === '/home')
check('Windows 文件取父目录', dirOfPath('D:\\proj\\a.txt') === 'D:\\proj')
check('Windows 盘根下文件取盘根', dirOfPath('C:\\a.txt') === 'C:\\')
check('无分隔符路径返回空', dirOfPath('a.txt') === '')
check('空串返回空', dirOfPath('') === '')

check('归一化去尾部斜杠', normalizeWorkspacePath('/home/a/') === '/home/a')
check('归一化去空白', normalizeWorkspacePath(' /home/a/// ') === '/home/a')
check('根路径归一化保留', normalizeWorkspacePath('/') === '/')
check('Windows 尾反斜杠去掉', normalizeWorkspacePath('D:\\proj\\') === 'D:\\proj')
check('Windows 盘根保留', normalizeWorkspacePath('C:\\') === 'C:\\')
check('空串归一化空', normalizeWorkspacePath('   ') === '')

console.log(`\n=== workspace-path 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
