Pod::Spec.new do |s|
  s.name           = 'CardCapture'
  s.version        = '0.1.0'
  s.summary        = 'LeadFair card capture: AVFoundation + Vision rectangle detection, perspective correction, text and barcode recognition'
  s.author         = 'LeadFair'
  s.homepage       = 'https://leadfair.example'
  s.license        = { :type => 'UNLICENSED' }
  s.platforms      = { :ios => '16.0' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.swift'
end
