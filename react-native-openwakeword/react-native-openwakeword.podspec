require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name         = 'react-native-openwakeword'
  s.version      = package['version']
  s.summary      = package['description']
  s.description  = package['description']
  s.license      = package['license']
  s.authors      = package['author'].to_s.empty? ? { 'Maintainer' => 'maintainer@example.com' } : package['author']
  s.homepage     = (package['repository'] && package['repository']['url']) || 'https://example.com'
  s.platforms    = { :ios => '13.0' }
  s.source       = { :git => 'https://github.com/your-org/react-native-openwakeword.git', :tag => "v#{s.version}" }

  s.source_files = 'ios/**/*.{h,m,mm,swift}'
  s.swift_version = '5.0'

  # Bundle ONNX models so consuming apps don't have to copy them manually.
  # Available at runtime via Bundle.main + "OpenWakeWordModels" sub-bundle.
  s.resource_bundles = {
    'OpenWakeWordModels' => ['ios/Resources/*.onnx']
  }

  s.dependency 'React-Core'
  s.dependency 'onnxruntime-objc', '~> 1.17.0'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17'
  }
end
