// Decides from the exact argument list whether a shell command only reads. It serves the two cases an OS
// sandbox cannot: Antigravity, whose permission request can only be answered yes or no, and gh, which
// needs the network that the read-only shell (read-only-shell.ts) takes away. Quotes and backslashes are
// resolved first, so an argument is judged as the program will receive it, and anything whose value
// depends on the shell (variables, substitution, brace expansion, input redirects) is not plain.

import { homedir } from "node:os"

interface Word { text: string; glob: boolean }
export interface PlainCommand {
  /** One entry per program started, arguments included. */
  programs: Word[][]
  /** The same command with every word quoted, so the shell runs exactly what was checked. */
  rendered: string
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

/** Undefined when the command is anything but simple commands joined by | ; && || or a newline. */
export function parsePlainCommand(command: string): PlainCommand | undefined {
  const programs: Word[][] = []
  const out: string[] = []
  let words: Word[] = []
  let word: Word | undefined
  let bare = true // the current word has no quoted part
  let brace = -1 // where an unquoted { opened in the current word
  let tilde = false // the current word starts with an unquoted ~
  const endWord = () => {
    if (!word) return
    // A shell expands {a,b} and {1..3} even when part of the word is quoted.
    if (brace >= 0) {
      const inner = word.text.slice(brace, word.text.lastIndexOf("}") + 1)
      if (inner.includes(",") || inner.includes("..")) return false
    }
    if (tilde) {
      if (!bare || !/^~(?:\/|$)/.test(word.text)) return false
      word.text = homedir() + word.text.slice(1)
    }
    words.push(word)
    out.push(quote(word.text))
    word = undefined
    bare = true
    brace = -1
    tilde = false
    return
  }
  const endCommand = () => {
    if (words.length) programs.push(words)
    words = []
  }
  const add = (text: string, glob = false) => {
    word ??= { text: "", glob: false }
    word.text += text
    word.glob ||= glob
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) return undefined
      add(command.slice(i + 1, end))
      bare = false
      i = end
    } else if (c === '"') {
      add("")
      bare = false
      for (i++; command[i] !== '"'; i++) {
        const d = command[i]
        if (d === undefined || d === "$" || d === "`" || d === "!") return undefined
        if (d === "\\") {
          const next = command[i + 1]
          if (next === undefined || next === "\n") return undefined
          if (/["\\$`]/.test(next)) { add(next); i++; continue }
        }
        add(d)
      }
    } else if (c === "\\") {
      const next = command[++i]
      if (next === undefined || next === "\n") return undefined
      add(next)
      bare = false
    } else if (c === " " || c === "\t") {
      if (endWord() === false) return undefined
    } else if (c === "\n" || c === ";" || c === "|" || (c === "&" && command[i + 1] !== ">")) {
      if (endWord() === false) return undefined
      const double = command[i + 1] === c && c !== "\n" && c !== ";"
      if (c === "&" && !double) return undefined
      if (c === "|" && command[i + 1] === "&") return undefined
      if (c !== "\n" && !words.length) return undefined
      endCommand()
      out.push(double ? c + c : c)
      if (double) i++
    } else if (c === ">" || c === "&") {
      // Only the redirects that discard output or join two streams.
      const redirect = /^(?:&>\s*\/dev\/null|>&\s*[12]|>>?\s*\/dev\/(?:null|stdout|stderr))(?=[\s;|&]|$)/.exec(command.slice(i))
      if (!redirect) return undefined
      let fd = ""
      if (c === ">" && word && bare && /^[12]$/.test(word.text)) { fd = word.text; word = undefined }
      else if (endWord() === false) return undefined
      out.push(fd + redirect[0])
      i += redirect[0].length - 1
    } else if (/[$`()<]/.test(c) || (/[#!=]/.test(c) && !word) || c < " ") {
      return undefined
    } else {
      if (c === "~" && !word) tilde = true
      if (c === "{" && brace < 0) brace = word?.text.length ?? 0
      add(c, /[*?[]/.test(c))
    }
  }
  if (endWord() === false) return undefined
  endCommand()
  return programs.length ? { programs, rendered: out.join(" ") } : undefined
}

type Check = (args: string[]) => boolean
const any: Check = () => true
const FIND_TESTS = new Set(("name iname path ipath wholename iwholename regex iregex regextype type xtype maxdepth mindepth size mtime mmin atime amin "
  + "ctime cmin newer newermt empty not and or a o print print0 printf ls prune perm user group uid gid links inum samefile daystart follow "
  + "mount xdev depth quit readable executable writable true false L H P E s x").split(" "))

/** Programs that cannot write or start another program with the arguments their check accepts. */
const READERS: Record<string, Check> = {
  cat: any, head: any, tail: any, grep: any, wc: any, echo: any, pwd: any, which: any, type: any, stat: any, ls: any, tr: any,
  cut: any, diff: any, jq: any, basename: any, dirname: any, realpath: any, true: any, false: any, test: any, cd: any,
  sort: (args) => args.every((a) => !a.startsWith("-") || /^-[bdfghinrsuzVMRc]*(?:[kt].*)?$/.test(a)
    || /^--(?:reverse|unique|numeric-sort|human-numeric-sort|version-sort|ignore-case|stable|(?:key|field-separator)=.*)$/.test(a)),
  // uniq IN OUT writes OUT.
  uniq: (args) => !args.includes("--") && args.filter((a) => !/^-./.test(a)).length <= 1,
  date: (args) => args.every((a) => /^(?:\+.*|-u|-R|-I[a-z]*|--(?:utc|iso-8601(?:=[a-z]+)?))$/.test(a)),
  tree: (args) => args.every((a) => !/^-[^-]*[oR]/.test(a) && !a.startsWith("--o")),
  find: (args) => args.every((a) => !a.startsWith("-") || /^-\d/.test(a) || FIND_TESTS.has(a.slice(1))),
  fd: (args) => args.every((a) => !/^--exec/.test(a) && !/^-[A-Za-z0-9]*[xX]/.test(a)),
  rg: (args) => args.every((a) => !/^--(?:pre(?:=|$)|hostname-bin)/.test(a)),
  git: isReadOnlyGit,
  gh: isReadOnlyGh,
}

const GIT_READ = new Set(["log", "show", "diff", "status", "blame", "grep", "ls-files", "ls-tree", "cat-file", "rev-parse", "rev-list",
  "describe", "shortlog", "merge-base", "name-rev", "for-each-ref", "show-ref", "diff-tree", "diff-index", "diff-files", "range-diff",
  "whatchanged", "cherry", "count-objects", "check-ignore", "check-attr", "version", "help"])
const GIT_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace"])
const GIT_PLAIN_FLAGS = /^(?:--(?:no-pager|no-optional-locks|literal-pathspecs|version|bare|(?:git-dir|work-tree|namespace)=.*)|-P)$/

/** Named reading subcommands only; -c and --config-env can name programs to run, so they are refused. */
function isReadOnlyGit(args: string[]): boolean {
  let i = 0
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    if (GIT_VALUE_FLAGS.has(args[i]!)) i++
    else if (!GIT_PLAIN_FLAGS.test(args[i]!)) return false
  }
  const sub = args[i]
  if (sub === undefined) return true
  const rest = args.slice(i + 1)
  if (sub === "remote") return rest.length === 0 || (rest.length === 1 && rest[0] === "-v")
  if (!GIT_READ.has(sub)) return false
  // Git accepts any unambiguous start of a long option: --output FILE, --open-files-in-pager and --ext-diff.
  if (rest.some((a) => /^--(?:ou|op|ext)/.test(a))) return false
  return sub !== "grep" || !rest.some((a) => /^-[A-Za-z0-9]*O/.test(a))
}

const GH_READ: ReadonlyMap<string, ReadonlySet<string> | "any"> = new Map<string, ReadonlySet<string> | "any">([
  ["search", "any"],
  ["repo", new Set(["view", "list"])],
  ["release", new Set(["view", "list"])],
  ["issue", new Set(["view", "list", "status"])],
  ["pr", new Set(["view", "list", "diff", "checks", "status"])],
  ["run", new Set(["view", "list"])],
  ["workflow", new Set(["view", "list"])],
  ["gist", new Set(["view", "list"])],
  ["label", new Set(["list"])],
  ["auth", new Set(["status"])],
])
const GH_API_FLAGS = new Set(["-i", "--include", "--paginate", "--slurp", "--silent", "--verbose"])
const GH_API_VALUE_FLAGS = new Set(["-H", "--header", "-q", "--jq", "-t", "--template", "-p", "--preview"])

/** "gh api" reads with GET or with a literal GraphQL query; other gh commands must be in GH_READ. */
function isReadOnlyGh(args: string[]): boolean {
  const [command, sub] = args
  if (command === undefined) return false
  if (command !== "api") {
    if (args.some((a) => a.startsWith("--web")) || (command !== "run" && args.some((a) => /^-[a-z]*w/.test(a)))) return false // starts a browser
    if (command === "auth" && args.some((a) => /^(?:--show|-[a-z]*t)/.test(a))) return false // prints the token
    const allowed = GH_READ.get(command)
    return allowed === "any" || (allowed !== undefined && sub !== undefined && allowed.has(sub))
  }
  const endpoints: string[] = []
  const fields: string[] = []
  const methods: string[] = []
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!
    const [flag, attached] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined]
    if (!arg.startsWith("-")) endpoints.push(arg)
    else if (GH_API_FLAGS.has(arg)) continue
    else if (/^-X./.test(arg)) methods.push(arg.slice(2))
    else if (flag === "-X" || flag === "--method") methods.push(attached ?? args[++i] ?? "")
    else if (["-f", "-F", "--field", "--raw-field"].includes(flag)) fields.push(attached ?? args[++i] ?? "")
    else if (GH_API_VALUE_FLAGS.has(flag)) {
      if (/method/i.test(attached ?? args[++i] ?? "") && /^(?:-H|--header)$/.test(flag)) return false
    } else return false
  }
  if (endpoints.length !== 1 || endpoints[0]!.includes("://")) return false // a full URL can name another host
  const graphql = endpoints[0] === "graphql"
  if (methods.some((m) => m.toUpperCase() !== "GET" && !(graphql && m.toUpperCase() === "POST"))) return false
  // A field turns a REST call into a POST; "@file" could hide a mutation from this check.
  return graphql ? fields.every((f) => !/mutation|=@|^@/i.test(f)) : fields.length === 0
}

/** The parsed command when every program in it is a known reader, else undefined. */
export function readOnlyCommand(command: string): PlainCommand | undefined {
  const parsed = parsePlainCommand(command)
  const reads = parsed?.programs.every(([program, ...args]) => {
    const name = program!.glob ? undefined : program!.text.replace(/^\/(?:usr\/|opt\/homebrew\/)?bin\//, "")
    if (!name || !Object.hasOwn(READERS, name)) return false
    // A pattern that starts a word can expand to a file named like an option; uniq would write to a second file.
    if (args.some((a) => a.glob && (name === "uniq" || /^[*?[]/.test(a.text)))) return false
    return READERS[name]!(args.map((a) => a.text))
  })
  return reads ? parsed : undefined
}

export function isReadOnlyBash(command: string): boolean {
  return readOnlyCommand(command) !== undefined
}

/** Readers whose every file is named in their arguments, with the options that would follow links or lists out of them. */
const SCOPED_READERS: Record<string, RegExp | undefined> = {
  cat: undefined, head: undefined, tail: undefined, stat: undefined, cut: undefined, tr: undefined, sort: undefined, uniq: undefined, echo: undefined, pwd: undefined,
  wc: /^--f/,
  ls: /^(?:-[^-]*[LH]|--de)/,
  grep: /^(?:-[^-]*[RS]|--de)/, // -S follows links in the grep of macOS
  rg: /^(?:-[^-]*L|--fo)/,
  find: /^-(?:[LH]|follow)/,
  fd: /^(?:-[^-]*[LC]|--fo|--ba)/, // -C changes the folder its other paths start from
}

const SCOPED_GIT_GLOBAL_FLAGS = /^(?:--(?:no-pager|no-optional-locks|literal-pathspecs|version)|-P)$/

function wordPaths(text: string): string[] {
  const paths = [text]
  // A path can be joined to its option: --file=PATH, -fPATH or -nfPATH.
  if (text.startsWith("-")) {
    if (text.includes("=")) paths.push(text.slice(text.indexOf("=") + 1))
    if (!text.startsWith("--")) for (let i = 2; i < text.length; i++) paths.push(text.slice(i))
  }
  return paths
}

function scopedGitAllowed(args: Word[], inside: (path: string) => boolean): boolean {
  let i = 0
  for (; i < args.length && args[i]!.text.startsWith("-"); i++) {
    if (args[i]!.glob || !SCOPED_GIT_GLOBAL_FLAGS.test(args[i]!.text)) return false
  }
  const sub = args[i]
  if (sub === undefined) return true
  if (sub.glob) return false
  for (const { text, glob } of args.slice(i + 1)) {
    if (glob) return false
    if (text.startsWith("-") && (/^--no-in/.test(text) || (sub.text === "grep" && /^--untr/.test(text)))) return false
    if (!wordPaths(text).every((path) => path === "" || inside(path))) return false
  }
  return true
}

/**
 * Whether a command reads nothing but paths `inside` accepts. Every word that could name a file counts as
 * one, so a search pattern that looks like an outside path is refused too. When `allowGit` is set, read-only
 * git commands in the current repository are also allowed, still refusing repo redirects and outside paths.
 */
export function readsOnlyInside(
  command: string,
  inside: (path: string) => boolean,
  opts: { allowGit?: boolean } = {},
): boolean {
  const parsed = readOnlyCommand(command)
  return parsed !== undefined && parsed.programs.every(([program, ...args]) => {
    const name = program!.text
    if (name === "git") return opts.allowGit === true && scopedGitAllowed(args, inside)
    if (!Object.hasOwn(SCOPED_READERS, name)) return false
    return args.every(({ text, glob }) => {
      if (glob || (text.startsWith("-") && SCOPED_READERS[name]?.test(text))) return false
      return wordPaths(text).every((path) => path === "" || inside(path))
    })
  })
}
