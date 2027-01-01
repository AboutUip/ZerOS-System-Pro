// Each CLI supplies its own toolMain. The Windows CRT must never convert path
// arguments to the active ANSI code page before we see them.
int toolMain(int argc, char** argv);

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <iostream>
#include <string>
#include <vector>

int wmain(int argc, wchar_t** argv) {
  std::vector<std::string> args(argc);
  std::vector<char*> pointers(argc + 1, nullptr);
  for (int i = 0; i < argc; ++i) {
    const auto convert = [&](char* out, int size) {
      return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argv[i], -1, out, size, nullptr, nullptr);
    };
    const int size = convert(nullptr, 0);
    args[i].resize(size);
    if (size == 0 || convert(args[i].data(), size) != size) {
      std::cerr << "Invalid UTF-16 in command-line argument " << i << '\n';
      return 2;
    }
    args[i].pop_back();
    pointers[i] = args[i].data();
  }
  return toolMain(argc, pointers.data());
}
#else
int main(int argc, char** argv) { return toolMain(argc, argv); }
#endif
