/** Current command domain coverage. Capacity is an actually admitted GPU
 * resource, not a previous count. The GPU independently emits actual compact
 * work for each range. A complete domain needs one depth-major executor;
 * limited devices explicitly cover disjoint current ranges with the SAME
 * solver and the complete service envelope, never a fixed prefix or debt. */
export interface TransportDomainRange {readonly base:number;readonly count:number;}
export interface TransportDomainPlan {readonly mode:"whole-domain"|"bounded-exact-fallback";readonly sourceUpper:number;readonly capacity:number;readonly ranges:readonly TransportDomainRange[];}
export function planTransportDomain(sourceUpper:number,admittedCapacity:number,alignment=1):TransportDomainPlan{
 if(!Number.isSafeInteger(sourceUpper)||sourceUpper<0||!Number.isSafeInteger(admittedCapacity)||admittedCapacity<1||!Number.isSafeInteger(alignment)||alignment<1)throw new RangeError("Invalid physical transport domain envelope");
 const capacity=Math.floor(admittedCapacity/alignment)*alignment;
 if(capacity<1)throw new RangeError("Admitted transport storage cannot hold one physical batch");
 const ranges:TransportDomainRange[]=[];
 for(let base=0;base<sourceUpper;base+=capacity)ranges.push(Object.freeze({base,count:Math.min(capacity,sourceUpper-base)}));
 return Object.freeze({mode:ranges.length<=1?"whole-domain":"bounded-exact-fallback",sourceUpper,capacity,ranges:Object.freeze(ranges)});
}
