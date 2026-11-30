// The shape of files.pharo.org/pharo-launcher/sources.list, cut short.
export const sourcesList = `OrderedCollection [
	PhLTemplateSource {
		#type : #URLGroup,
		#name : 'Official distributions',
		#templates : OrderedCollection [
			PhLTemplateSource {
				#type : #URL,
				#name : 'Pharo 14.0 - 64bit (stable)',
				#url : URL [ 'https://files.pharo.org/image/140/latest-64.zip' ]
			},
			PhLTemplateSource {
				#type : #URL,
				#name : 'Moose Suite 13 (stable)',
				#url : URL [ 'https://github.com/moosetechnology/Moose/releases/download/continuous/Moose13-x64.zip' ]
			}
		]
	},
	PhLTemplateSource {
		#type : #HttpListing,
		#name : 'Pharo 14.0 (development version)',
		#url : URL [ 'https://files.pharo.org/image/140/' ],
		#filterPattern : 'href="(Pharo-?14.0.0-[^"]*-64bit-[^"]*.zip)"'
	},
	PhLTemplateSource {
		#type : #URLGroup,
		#name : 'Deprecated distributions',
		#templates : OrderedCollection [
			PhLTemplateSource {
				#type : #URL,
				#name : 'Pharo 9.0 - 64bit (old stable)',
				#url : URL [ 'https://files.pharo.org/image/90/stable-64.zip' ]
			}
		]
	}
]`;
