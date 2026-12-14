const {indexSource,copyDesign,editField}=require('../../../../site/src/studio/cameraSource.js') as {
 indexSource:(text:string)=>unknown;
 copyDesign:(revision:unknown,name:string,design:string)=>string;
 editField:(revision:unknown,name:string,key:string,value:string)=>string;
};
export const writeWorldPreview=(text:string,name:string,key:string,value:string)=>editField(indexSource(text),name,key,value);
export const applyCameraDesign=(text:string,name:string,design:string)=>copyDesign(indexSource(text),name,design);
