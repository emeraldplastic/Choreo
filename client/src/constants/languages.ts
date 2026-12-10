export type SupportedLanguage = 'javascript' | 'python' | 'cpp' | 'rust';

export interface LanguageOption {
  id: SupportedLanguage;
  label: string;
  fileName: string;
  defaultCode: string;
}

export const LANGUAGE_OPTIONS: LanguageOption[] = [
  {
    id: 'javascript',
    label: 'JavaScript',
    fileName: 'main.js',
    defaultCode: `// Welcome to Choreo 🎭
// Start typing — your collaborators will see every keystroke and cursor in real time.

function fibonacci(n) {
  if (n <= 1) return n;
  return fibonacci(n - 1) + fibonacci(n - 2);
}

console.log('fib(10) =', fibonacci(10));
console.log('Hello from Choreo!');
`,
  },
  {
    id: 'python',
    label: 'Python',
    fileName: 'main.py',
    defaultCode: `# Welcome to Choreo 🎭
def fibonacci(n: int) -> int:
    if n <= 1:
        return n
    return fibonacci(n - 1) + fibonacci(n - 2)

print(f"fib(10) = {fibonacci(10)}")
print("Hello from Python in Choreo!")
`,
  },
  {
    id: 'cpp',
    label: 'C++ (GCC)',
    fileName: 'main.cpp',
    defaultCode: `// Welcome to Choreo 🎭
#include <iostream>

int fibonacci(int n) {
    if (n <= 1) return n;
    return fibonacci(n - 1) + fibonacci(n - 2);
}

int main() {
    std::cout << "fib(10) = " << fibonacci(10) << std::endl;
    std::cout << "Hello from C++20 in Choreo!" << std::endl;
    return 0;
}
`,
  },
  {
    id: 'rust',
    label: 'Rust',
    fileName: 'main.rs',
    defaultCode: `// Welcome to Choreo 🎭
fn fibonacci(n: u32) -> u32 {
    match n {
        0 | 1 => n,
        _ => fibonacci(n - 1) + fibonacci(n - 2),
    }
}

fn main() {
    println!("fib(10) = {}", fibonacci(10));
    println!("Hello from Rust in Choreo!");
}
`,
  },
];

const LANGUAGE_MAP = new Map<SupportedLanguage, LanguageOption>(
  LANGUAGE_OPTIONS.map((opt) => [opt.id, opt]),
);

export function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return typeof value === 'string' && LANGUAGE_MAP.has(value as SupportedLanguage);
}

export function getLanguageOption(lang: SupportedLanguage): LanguageOption {
  return LANGUAGE_MAP.get(lang) || LANGUAGE_OPTIONS[0];
}
